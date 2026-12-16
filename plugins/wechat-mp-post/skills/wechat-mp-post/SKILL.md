---
name: wechat-mp-post
description: 微信公众号投稿：把文章以 HTML + 内联样式（禁止 class / <style> / 外链 CSS，不能用 Markdown）写入指定公众号草稿并可发布。正文主体文字不要设置颜色（交给微信亮/暗色自动适配）；标题、强调、引用、代码等局部设色必须在亮色与暗色背景下都清晰可读；必须做必要排版美化，但排版指南只是建议，可按内容自定义。用户要求写公众号文章、公众号投稿、存草稿或发布公众号时使用。
---

# 微信公众号投稿

用本插件把文章按公众号要求排版成 HTML，存进指定公众号的草稿箱，并在用户确认后发布。

> **排版指南只是建议**：下面的版式、字号、配色与组件范式用于帮你快速产出合格的公众号排版，**不是必须逐条遵守**。你可以根据文章主题与内容做自定义美化（品牌色、栏目风格、装饰元素等），只要遵守下面的硬性规则并通过 `validate_content` 检查即可。

## 多公众号：先确认目标，不要混淆

- 用户可能添加了多个公众号条目（每个条目 = 一个公众号，分别绑定给 Bot）。每个条目有自己的**备注**，它会出现在工具描述里；`get_account_context` 也会返回当前条目的备注与脱敏 AppID。
- 每次开始前先调用 `get_account_context` 确认**当前条目是哪个公众号**，并核对用户的请求。
- 如果 Bot 同时绑定了多个公众号条目，而用户没说投哪个：先向用户确认目标公众号（列出备注），不要猜测；不同公众号的 AppID / 草稿 / 素材互不相通。
- 给用户的汇报里始终带上「目标公众号：<备注或脱敏 AppID>」。

## 硬性规则（不可违反）

1. **正文必须是 HTML，不能是 Markdown 或纯文本**。标题用 `<h2>`/`<h3>` 或 `section`，段落用 `<p>`/`section`，强调用 `<strong>`/`<em>`，列表用 `<ul>/<ol>`，代码用 `<pre><code>`，引用用 `<blockquote>` 或带边框的 `section`。
2. **样式必须全部内联**：每个元素写 `style="..."`。
   - **禁止 `class` 属性**（微信会去掉 class 与样式表，样式会丢）；
   - **禁止 `<style>` 标签、`<link>` 外链 CSS**；
   - **禁止 `<script>`、事件属性（`onclick` 等）、`javascript:` 链接、iframe / form / object / embed**。
3. **正文主体文字颜色不能自己设置**：微信有亮色与暗色两种显示模式，正文默认文字颜色交给微信自动适配。
   - 不要把 `color` 写进最外层容器（`section` / `div`）或普通段落 `<p>` / `<li>`（这两类违规会被 `validate_content` 报 error 并阻止 `create_draft`）；
   - 正文容器只设字号、行高、字距、段距等，例如 `font-size:16px; line-height:1.75; letter-spacing:0.5px;`，**不写 `color`**。
4. **其它需要设色的文字（章节标题、强调、引用、代码等）必须在亮色和暗色背景下都清晰可读**：
   - 避开纯黑 `#000`、纯白 `#fff`、很浅的灰（`#999`、`#aaa`、`#cbd5e1` 等，白底上看不清）和很深的颜色（深蓝 / 深灰在暗底上看不清）；
   - 选用中等亮度的强调色，确保同时与白底（`#ffffff`）和暗底（约 `#181818`）对比度 ≥ 3:1；
   - 相对稳妥的参考色（仍需用 `validate_content` 复核）：蓝 `#2563eb`、青绿 `#0f766e`、琥珀 `#b45309`、紫 `#7c3aed`、灰蓝 `#6b7280`、亮蓝 `#3b82f6`、绿 `#059669`、红 `#ef4444`；
   - 代码块 / 深色卡片可以「自带背景 + 浅色文字」（文字颜色与自己的深色背景对比 ≥ 3:1），例如深色底 `#1e293b` 配浅灰文字 `#e2e8f0`；不要给大面积正文加固定纯白背景（暗色模式下会出现刺眼白块）。
   - 写完先调用 `validate_content`，逐条看 `colors` 与 `warnings`（它会给出每个颜色在亮 / 暗背景下的对比度）。
5. **必须做必要的排版美化**：不能只是裸 `<p>` 堆段落。至少做到：
   - 章节标题大号、加粗、有装饰细节（左边框色条、序号、上下留白、底部细线等）；
   - 引用块、代码块、行内代码、强调内容、列表、分割线、图片说明都有样式；
   - 留白节奏统一（段落间距、行高、章节间距、页边距），全文配色不超过 2–3 种强调色。
6. **正文长度限制**：微信要求正文少于 2 万字符且小于 1MB；标题 ≤ 32 字，作者 ≤ 16 字，摘要 ≤ 120 字（不填摘要时微信抓取正文前 54 字）。超限会被 `validate_content` / `create_draft` 拦下。

## 工具与标准流程

| 工具 | 作用 |
|---|---|
| `get_account_context` | 只读。确认当前公众号（备注 / 脱敏 AppID）、token 与连通性、正文规范摘要。**每次先调** |
| `validate_content` | 只读。检查标题 / 摘要长度、HTML、内联样式、颜色对比度（亮 / 暗）、本机图片可读性与大小。返回 `errors`（必须修）与 `warnings`（建议修） |
| `upload_content_image` | 上传单张正文图片（本机路径 / data URI，jpg/png <1MB）→ 微信 URL |
| `upload_cover_image` | 上传封面为永久素材 → `media_id`（即 `thumb_media_id`）；也可直接传 `create_draft.cover_image` |
| `create_draft` | 创建图文草稿（不发布）。会先校验内容，自动上传正文图片并替换 src、上传封面 |
| `get_draft` / `list_drafts` | 只读。查看草稿详情 / 草稿列表 |
| `update_draft` | 更新草稿（整篇覆盖） |
| `delete_draft` | 删除草稿（不可撤销，需用户确认） |
| `publish_draft` | 提交发布（**需用户明确确认，发布后公开且不可撤回**） |
| `get_freepublish_status` | 查询发布任务状态（0 成功 / 1 发布中 / 2 原创失败 / 3 常规失败 / 4 平台审核不通过 / 5 已删除 / 6 被封禁） |
| `list_published` | 已发布消息列表（需认证账号） |

流程：

1. `get_account_context`：确认目标公众号、凭据和连通性。若返回 IP 白名单错误（40164），把返回的出口 IP 和「微信公众平台 → 设置与开发 → 基本配置（开发接口管理）→ IP 白名单」操作步骤告诉用户，等用户加好后重试；不要反复重试。
2. 与用户确认关键信息（目标公众号、标题、作者、摘要、是否发布、是否开评论）；用户已给全就直接做。
3. 生成 HTML 正文（按下方范式与硬性规则），图片用本机绝对路径或 `data:` URI（jpg/png <1MB），封面准备一张本机图片。
4. 调用 `validate_content`，把 `errors` 全部修掉、按 `warnings` 调整颜色与排版，直到 `ok: true`。
5. 调用 `create_draft`（传 `title`、`content_html`、`cover_image`，可选 `author`、`digest`、`content_source_url`、`need_open_comment`、`only_fans_can_comment`）。成功后返回 `media_id`；需要时可 `get_draft` 复核。
6. **发布前必须向用户复述**：目标公众号（备注）、标题、摘要 / 作者、以及「发布后公开可见且不可撤回，平台可能审核不通过」，取得用户明确同意后再调用 `publish_draft`。用户没明确说要发布时，到草稿为止。
7. `publish_draft` 只代表任务提交成功；隔一会儿用 `get_freepublish_status` 查询 `publish_status`，成功时把文章链接给用户，失败时按状态说明原因。

常见错误怎么说给用户：

- **40164 IP 白名单**：把错误里给出的当前出口 IP 告诉用户；说明 VPN / 代理会改变出口 IP，需在公众号后台「IP 白名单」里加入新 IP 并等几分钟生效。
- **48001 权限不足**：2025 年 7 月起发布接口仅认证公众号 / 服务号可用；个人主体或未认证账号可以创建草稿，但接口发布会被拒，可先让用户到草稿箱手动发表。
- **40001 / 40125 / 40013**：AppID / AppSecret 不对或 token 失效，请用户核对条目里的凭据。
- **40009 / 40005**：图片过大或格式不对（正文图片：jpg/png，小于 1MB；封面：jpg/png/bmp/gif，≤ 10MB），压缩或转换后重试。
- **45009 / 45011**：触发频率限制，稍后再试，不要连续重试。
- 记住：任何情况下都不要把 AppSecret 或 access_token 写进回复、日志或草稿正文。

## 排版范式（可直接套用；可按内容自定义）

> 指南只是建议。下面给出一套在亮 / 暗模式下都稳的起点，你可以替换配色、标题装饰与组件样式，只要遵守硬性规则。

### 1. 整体容器

```html
<section style="font-size:16px; line-height:1.75; letter-spacing:0.5px; word-break:break-word;">
  <!-- 不要在这里写 color，也不要写纯白背景 -->
  ...
</section>
```

### 2. 章节标题（大号、加粗、带装饰）

```html
<section style="margin:32px 0 16px; padding-left:12px; border-left:4px solid #2563eb; font-size:20px; font-weight:700; line-height:1.4;">
  一、章节标题
</section>
```

可换装饰：序号徽标、上下双线、标题下方短横线（`border-bottom:2px solid #2563eb; padding-bottom:6px;`）。小标题可用 `font-size:18px`。

### 3. 正文段落与强调

```html
<p style="margin:0 0 16px;">普通段落不设 color，由微信自动适配。这里是<strong style="color:#2563eb; font-weight:700;">重点强调</strong>，这里是<span style="color:#b45309; font-weight:600;">补充提醒</span>。</p>
```

- 局部强调只包住关键词，不要整段设色；
- 全文强调色控制在 1–2 种，避免每段换色。

### 4. 引用块

```html
<section style="margin:20px 0; padding:12px 16px; border-left:3px solid #0f766e; background-color:rgba(15,118,110,0.08); border-radius:6px; font-size:15px; line-height:1.7;">
  引用内容或重要结论。半透明底色在亮 / 暗模式下都会自然融合。
</section>
```

### 5. 代码块与行内代码

```html
<section style="margin:20px 0; padding:14px 16px; background-color:#1e293b; border-radius:8px; overflow-x:auto;">
  <pre style="margin:0; white-space:pre-wrap; word-break:break-all; font-family:Menlo,Consolas,monospace; font-size:13px; line-height:1.6; color:#e2e8f0;"><code>const hello = 'world';</code></pre>
</section>
```

```html
<p style="margin:0 0 16px;">行内代码用 <code style="padding:2px 6px; border-radius:4px; background-color:rgba(100,116,139,0.16); font-family:Menlo,Consolas,monospace; font-size:14px;">npm run build</code>，不要给它设固定的深 / 浅文字色。</p>
```

HTML 特殊字符（`<`、`>`、`&`）在代码块内要转义为 `&lt;`、`&gt;`、`&amp;`。

### 6. 列表

```html
<ul style="margin:12px 0 18px; padding-left:22px;">
  <li style="margin:6px 0; line-height:1.75;">列表项一</li>
  <li style="margin:6px 0; line-height:1.75;">列表项二</li>
</ul>
```

### 7. 图片与图注

```html
<img src="/absolute/path/to/figure.png" alt="说明" style="display:block; max-width:100%; margin:16px auto; border-radius:8px;">
<p style="margin:6px 0 18px; text-align:center; font-size:13px; line-height:1.6; color:#6b7280;">图 1：图注（如设色，需通过亮 / 暗对比度检查）</p>
```

图片 src 写本机绝对路径或 `data:image/png;base64,...`，`create_draft` 会先上传并替换成微信图床 URL；不要写外部 http(s) 图片（会被微信过滤）。

### 8. 分割线与留白

```html
<section style="margin:28px auto; width:42%; height:1px; background-color:rgba(100,116,139,0.45);"></section>
```

- 章节之间留 28–36px 间距，段落之间 14–18px，行高 1.75 左右，正文 15–16px；
- 全文强调色不超过 3 种（含标题装饰）；
- 长文每 2–4 段插入一个小标题、分割线或图片，给读者节奏感。

更详细的排版参考见 `references/layout-guide.md`（同样是建议，可按内容取舍）。
