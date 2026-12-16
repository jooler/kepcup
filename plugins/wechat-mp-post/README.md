# 微信公众号投稿

让 Bot 把文章按公众号排版规范写成 **HTML（内联样式）**，投稿到指定微信公众号：支持添加**多个公众号**条目分别绑定给不同 Bot，直接调用微信公众平台官方服务端接口，**先保存为草稿，经你确认后再提交发布**。

- 投稿正文必须是 HTML，样式全部内联，禁止 `class` / `<style>` / 外链 CSS / 脚本；
- 正文主体文字颜色交给微信自动适配亮色 / 暗色模式；局部设色（标题、强调、引用、代码等）会做亮 / 暗背景对比度检查；
- 内置排版规范与可套用的排版范式（章节标题、引用块、代码块、强调、图注、分割线等），并明确「指南只是建议，可按内容自定义」；
- AppSecret 只保存在本机密钥库、经环境变量注入；access_token 按 AppID 缓存到本机插件数据目录（0600）；任何工具输出 / 错误都不回显凭据。

## 安装前准备

1. **一个公众号的后台凭据**：登录微信公众平台 → 设置与开发 → 基本配置（或「开发接口管理」），拿到 **AppID** 与 **AppSecret**（AppSecret 重置后只显示一次，请保存好）。
2. **把本机出口公网 IP 加入 IP 白名单**：同一页面找到「IP 白名单」，填入本机当前出口 IP 并保存（管理员扫码确认，通常几分钟内生效）。
   - 如果使用 VPN / 代理，出口 IP 会变化，需要把新 IP 也加入白名单；插件遇到 `40164` 时会把你当前的出口 IP 直接返回在提示里。
3. **发布权限**：自 2025 年 7 月起，微信收回了个人主体、企业主体未认证等账号的发布接口权限（`48001`）。这类账号仍可以**创建草稿**，但接口发布会被拒；接口发布需要已认证的公众号或服务号权限。

## 添加公众号并绑定给 Bot

1. 安装本插件（推荐在扩展中心安装 `dist/wechat-mp-post-0.1.0.kepcup`）。
2. 打开「扩展中心 → 已安装 → 微信公众号投稿 → 管理」，点添加条目，每条对应一个公众号：
   - **备注**（选填）：如「主号 · 科技」「资讯号」；会显示在 Bot 的工具描述里，多公众号时用于识别目标；
   - **AppID**（必填）；
   - **AppSecret**（必填，敏感字段，只进本机密钥库）；
   - **默认作者**（选填）：创建草稿不传作者时使用（≤16 字）。
3. 需要多个公众号就添加多个条目；每个 AppID 各自缓存 token，互不影响。
4. 到 Bot 详情展开「插件」卡片，勾选要交给这个 Bot 使用的公众号条目（可以只勾一个，也可以绑定多个让 Bot 按备注选）。

## Bot 怎么用

绑定后 Bot 会看到 12 个工具：

| 工具 | 类型 | 作用 |
|---|---|---|
| `get_account_context` | 只读 | 备注 / 脱敏 AppID / 默认作者、token 与连通性、IP 白名单错误指引、正文规范摘要。投稿前先调用 |
| `validate_content` | 只读 | 检查标题 / 摘要长度、HTML、内联样式、颜色亮暗对比度、本机图片格式 / 大小 |
| `upload_content_image` | 写 | 上传正文单张图片（本机绝对路径 / data URI，jpg/png <1MB）→ 微信 URL |
| `upload_cover_image` | 写 | 上传封面为永久素材 → `thumb_media_id` |
| `create_draft` | 写 | 创建草稿（自动上传正文图片并替换 src、自动上传封面）；校验不过会拒绝 |
| `get_draft` / `list_drafts` | 只读 | 查看草稿详情 / 草稿列表 |
| `update_draft` | 写 | 更新草稿（整篇覆盖） |
| `delete_draft` | 写（需确认） | 删除草稿，不可撤销 |
| `publish_draft` | 写（需确认） | 提交发布；发布后公开且不可撤回，可能被平台审核不通过 |
| `get_freepublish_status` | 只读 | 查询发布状态（0 成功 / 1 发布中 / 2 原创失败 / 3 常规失败 / 4 平台审核不通过 / 5 已删除 / 6 被封禁） |
| `list_published` | 只读 | 已发布消息列表（认证账号 / 服务号） |

典型对话：

> 用户：把下面这篇稿子投到「主号 · 科技」，标题《…》，先存草稿给我看。
> Bot：`get_account_context` → 按规范写 HTML（内联样式、主体不设色、标题 / 引用 / 代码美化）→ `validate_content` → `create_draft`（正文图片本机路径自动上传、封面自动上传）→ `get_draft` 复核 → 返回草稿 `media_id`。
>
> 用户：可以，发布吧。
> Bot：复述目标公众号与标题 → 用户确认 → `publish_draft` → 稍后 `get_freepublish_status` 返回文章链接。

### 正文与图片规则

- 正文**必须是 HTML**，所有样式内联 `style="..."`；不能用 `class`、`<style>`、`<link>`、`<script>`、iframe / form、事件属性或 `javascript:` 链接。
- **正文主体文字不要设 `color`**（交给微信亮 / 暗色自动适配）：最外层容器与普通段落（`<p>` / `<li>`）直接设 `color` 会被 `validate_content` 报 **error** 并导致 `create_draft` 拒绝，硬性拦下；标题、强调、引用、代码等局部设色要在白底与暗底都清晰（对比度不足只是 warning，校验工具会算 WCAG 对比度，`<3:1` 告警）。自定义美化可用加粗、`<span>`、自有背景等实现。
- 必须做必要排版美化（章节标题大号加粗 + 装饰、引用块、代码块、强调、列表、分割线、图注、留白）；排版指南只是建议，Bot 可按内容自定义。
- 标题 ≤32 字、作者 ≤16 字、摘要 ≤120 字；正文 <2 万字符且 <1MB。
- 正文图片用**本机绝对路径**或 `data:image/...;base64,...`（jpg/png，<1MB），`create_draft` 会自动上传并替换成微信图床 URL；不要写外部 http(s) 图片（会被微信过滤，插件不下载远程图片）。
- 封面：`create_draft` 的 `cover_image`（jpg/png/bmp/gif，≤10MB，本机绝对路径或 data URI）或已有永久素材 `thumb_media_id`。

## 限制与已知事项

- **发布受权重**：见上文「发布权限」；`publish_draft` 提交成功只代表任务已提交，最终状态以下次 `get_freepublish_status` 为准（建议稍等几十秒到几分钟再查）。
- **IP 白名单**：只校验获取 access_token 的请求；出口 IP 变化（VPN）需重新加白。插件把 `40164` 转成带当前 IP 的中文指引。
- **不下载远程图片**：避免 SSRF，只接受本机路径与 data URI。
- **本机图片路径无目录白名单**：正文 / 封面图片接受任意本机绝对路径（或 `file://`），仅按文件头识别为 jpg / png / gif / bmp 并校验大小，不限制目录；请只对可信内容使用。`validate_content` 是只读免确认工具，会读取该路径图片的元数据（格式 / 大小），但不返回文件内容；真正读取并上传的 `upload_content_image` / `upload_cover_image` / `create_draft` 仍需确认。
- **对比度只是警告**：局部设色在亮 / 暗背景下对比度不足（<3:1）只返回 warning，不阻止创建草稿；主体容器与普通段落设 `color` 才是 error（`create_draft` 会拒绝）。
- **单篇图文**：首版只支持单篇 `news` 图文草稿；图片消息 `newspic`、多图文草稿、`freepublish/delete` 未提供。
- **真机验证**：真实公众号草稿链路已由用户真机测试通过（2026-12-16）；接口发布需已认证账号，手机微信亮 / 暗色下排版效果、`update_draft` 不传封面时微信是否保留原封面仍建议真机确认（详见 `DESIGN.md` §8）。

## 本地开发、构建与测试

```sh
cd plugins/wechat-mp-post
node build.mjs                 # 校验清单一致性 + esbuild 单文件 + 生成 mcp/wechat-mp-post.mcpb
node --test test/html.test.js test/integration.test.js   # 26 个用例，用本地 mock，不联网
```

打包 `.kepcup`（仓库根目录执行）：

```sh
node packages/app-validator/dist/cli.js validate plugins/wechat-mp-post
node packages/app-validator/dist/cli.js pack plugins/wechat-mp-post \
  --out plugins/wechat-mp-post/dist/wechat-mp-post-0.1.0.kepcup
```

本地安装：KepCup → 扩展中心 → 从本地文件安装 → 选择 `dist/wechat-mp-post-0.1.0.kepcup`（本地开发者包会有「未审核」提示）。

- 数据目录：`~/.kepcup/plugin-data/io.kepcup/wechat-mp-post/`（token 缓存 `token-<hash>.json`，按 AppID 隔离，权限 0600）。
- 调试：设置 `WECHAT_MP_DEBUG=1` 可把工具失败原因打到 stderr（不含凭据）。
