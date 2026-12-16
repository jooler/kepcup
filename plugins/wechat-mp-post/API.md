# 微信公众平台接口调研（API）

调研日期：2026-12-16。以下全部来自微信开放文档（公众号 / 服务端），链接见各节；除特别注明外均为官方文档结论，**尚未用真实公众号凭据实测**（插件端到端测试用本地 mock 模拟这些响应）。

> 文档基准：`developers.weixin.qq.com/doc/subscription/...`（原「公众号（含订阅号与服务号）」文档已升级为「公众号（原订阅号）」与「服务号」两套；本插件按公众号文档实现，服务号接口路径与字段一致）。

## 1. 账号前置条件

| 项 | 说明 |
|---|---|
| AppID / AppSecret | 微信公众平台 → 设置与开发 → 基本配置（或「开发接口管理」）。AppID 以 `wx` 开头；AppSecret 需管理员生成 / 重置，只显示一次。 |
| IP 白名单 | **调用获取 access_token 的接口有 IP 白名单校验**。需在公众平台后台 → 设置与开发 → 基本配置 / 开发接口管理 → IP 白名单添加本机出口公网 IP（支持添加多个；保存后约数分钟生效）。不在白名单时返回 `40164 invalid ip <ip>, not in whitelist`。VPN / 代理会改变出口 IP。 |
| 认证与接口权限 | 草稿箱、素材、正文图片上传接口：公众号 / 服务号一般可用。**发布能力（`freepublish/*`）自 2025 年 7 月起，个人主体账号、企业主体未认证账号及不支持认证的账号会被回收调用权限**（适用性标注为「公众号：仅认证」「服务号：✔」）。未认证账号仍可创建草稿，但调用发布接口通常返回 `48001 api unauthorized`。 |
| 频率限制 | 全局 `45009`（日额度用尽）/ `45011`（分钟频率超限）。`stable_token` 限制 1 万次/分钟、50 万次/天；强制刷新每天 20 次且间隔 ≥30 秒。公众号后台可查看各接口日调用上限与配额。 |
| 素材数量 | 永久素材：图文消息素材、图片素材上限 100,000，其他类型 1,000。 |

参考：<https://developers.weixin.qq.com/doc/subscription/guide/dev/api/limit.html>、<https://developers.weixin.qq.com/doc/subscription/guide/product/publish.html>

## 2. 获取接口调用凭据（access_token）

- **推荐稳定版**：`POST https://api.weixin.qq.com/cgi-bin/stable_token`
  - 请求体 JSON：`{ "grant_type": "client_credential", "appid": "APPID", "secret": "APPSECRET", "force_refresh": false }`（`force_refresh` 可选，默认 false）
  - 返回：`{ "access_token": "...", "expires_in": 7200 }`
  - 普通模式有效期内重复调用不会更新 token（返回同一 token 与剩余有效期）；`force_refresh: true` 会令旧 token 失效并签发新 token。
  - 与 `getAccessToken` 的 token **互相隔离**，推荐替代旧接口。
  - 错误码：`40013` 无效 AppID、`40125` 无效 AppSecret、`40164` IP 不在白名单、`40243` AppSecret 冻结、`45009` 日额度、`45011` 分钟频率、`-1` 系统繁忙；`89503/89506/89507` 需管理员确认 / 拒绝该 IP。
- **旧版**（不采用）：`GET /cgi-bin/token?appid=...&secret=...&grant_type=client_credential`，有效 7200 秒，与稳定版隔离。
- **插件策略**：只使用 `stable_token`；token 与过期时间缓存到 `~/.kepcup/plugin-data/io.kepcup/wechat-mp-post/token-<sha256(appId)>.json`（0600，按 AppID 隔离，不存 AppSecret）；提前最多 300 秒视为过期；遇 `40001 / 40014 / 42001 / 42007` 清缓存并以 `force_refresh: true` 重试一次；不把 token / 密钥写入任何输出或日志。

文档：<https://developers.weixin.qq.com/doc/subscription/api/base/api_getstableaccesstoken>、<https://developers.weixin.qq.com/doc/subscription/api/base/api_getaccesstoken>

## 3. 草稿箱接口

所有接口 `POST/GET https://api.weixin.qq.com/cgi-bin/... ?access_token=ACCESS_TOKEN`，返回体带 `errcode` / `errmsg`（成功时部分接口省略或 `errcode: 0`）。

### 3.1 新增草稿 `POST /cgi-bin/draft/add`

请求体：`{ "articles": [ { ... } ] }`（单篇图文一个元素）。

| 字段 | 必填 | 限制 / 说明 |
|---|---|---|
| `article_type` | 否 | `news`（图文消息，默认）/ `newspic`（图片消息） |
| `title` | 是 | **总长度不超过 32 个字**；直接传 UTF-8 字符串，不要传 `\uXXXX` 转义 |
| `author` | 否 | **不超过 16 个字** |
| `digest` | 否 | 摘要 **不超过 120 个字**（仅单图文有摘要；不填默认抓取正文前 54 字） |
| `content` | 是 | HTML；**必须少于 2 万字符、小于 1MB**；会去除 JS；**正文图片 URL 必须来自 `media/uploadimg` 接口，外部图片 URL 会被过滤** |
| `content_source_url` | 否 | 「阅读原文」链接，≤1KB |
| `thumb_media_id` | `news` 时**必填** | 封面图片素材 ID，**必须是永久素材 media_id**（通过 `material/add_material` 得到） |
| `need_open_comment` | 否 | 0 不打开（默认）/ 1 打开 |
| `only_fans_can_comment` | 否 | 0 所有人（默认）/ 1 仅粉丝 |
| `cover_info` | 否 | 封面裁剪 `crop_percent_list`（`ratio`: `2.35_1` / `1_1` 等） |

返回：`{ "media_id": "..." }`（≤128 字符）。草稿被群发或发布后将从草稿箱移除。
错误码（常见）：`53404/53405/53406` 商品带货相关。

文档：<https://developers.weixin.qq.com/doc/subscription/api/draftbox/draftmanage/api_draft_add.html>

### 3.2 获取草稿详情 `POST /cgi-bin/draft/get`

请求 `{ "media_id": "..." }`；返回 `{ "news_item": [ { article_type, title, author, digest, content, content_source_url, thumb_media_id, need_open_comment, only_fans_can_comment, cover_info, url, ... } ] }`（`url` 为草稿临时链接）。错误码 `40007 invalid media_id`。
文档：<https://developers.weixin.qq.com/doc/subscription/api/draftbox/draftmanage/api_getdraft.html>

### 3.3 更新草稿 `POST /cgi-bin/draft/update`

请求 `{ "media_id": "...", "index": 0, "articles": { ...单篇图文对象... } }`（注意 `articles` 是**对象**，不是数组）。字段同新增草稿（`title`、`content` 必填；`thumb_media_id` 可选）。错误码 `40007 / 40114 / 41039 / 45166` 等。
文档：<https://developers.weixin.qq.com/doc/subscription/api/draftbox/draftmanage/api_draft_update.html>

### 3.4 删除草稿 `POST /cgi-bin/draft/delete`

请求 `{ "media_id": "..." }`；返回 `{ errcode, errmsg }`。**不可撤销**。错误码 `40007`。
文档：<https://developers.weixin.qq.com/doc/subscription/api/draftbox/draftmanage/api_draft_delete.html>

### 3.5 草稿列表 `POST /cgi-bin/draft/batchget`

请求 `{ "offset": 0, "count": 10, "no_content": 1 }`（`count` 1–20；`no_content=1` 不返回正文）。返回 `{ total_count, item_count, item: [ { media_id, content: { news_item: [...] }, update_time } ] }`。
文档：<https://developers.weixin.qq.com/doc/subscription/api/draftbox/draftmanage/api_draft_batchget.html>

### 3.6 草稿总数 `GET /cgi-bin/draft/count`

返回 `{ "total_count": 15 }`。插件用它做连通性检查（只读、轻量）。
文档：<https://developers.weixin.qq.com/doc/subscription/api/draftbox/draftmanage/api_draft_count.html>

## 4. 正文图片上传 `POST /cgi-bin/media/uploadimg`

- `multipart/form-data`，字段 `media` 为图片文件。
- 官方限制：**仅支持 jpg / png，大小必须小于 1MB**；不占用永久素材 100,000 张的额度。
- 返回 `{ "url": "http://mmbiz.qpic.cn/...", "errcode": 0, "errmsg": "ok" }`；把该 URL 写进正文 `<img src>`。草稿接口会过滤外部图片 URL。
- 错误码：`40005 invalid file type`、`40009 invalid image size`。
文档：<https://developers.weixin.qq.com/doc/subscription/api/notify/message/api_uploadimage.html>

## 5. 封面上传：永久素材 `POST /cgi-bin/material/add_material?access_token=...&type=image`

- `multipart/form-data`，字段 `media` 为图片文件（`type=image`）。
- 图片限制：**≤10MB，支持 bmp / png / jpeg / jpg / gif**；永久图片素材新增后返回 `media_id` 与 `url`（`url` 可在腾讯系域名内使用）。
- 返回 `{ "media_id": "...", "url": "..." }`；`media_id` 用作草稿的 `thumb_media_id`（必须永久素材 ID，不能是临时素材）。
- 错误码：`40005`、`40009`、`40007`。
文档：<https://developers.weixin.qq.com/doc/subscription/api/material/permanent/api_addmaterial.html>、<https://developers.weixin.qq.com/doc/subscription/guide/product/asset.html>

## 6. 发布能力

> 2025 年 7 月起，个人主体账号、企业主体未认证账号及不支持认证的账号被回收发布接口调用权限。发布接口适用范围：公众号「仅认证」、服务号「✔」。

### 6.1 发布草稿 `POST /cgi-bin/freepublish/submit`

- 请求 `{ "media_id": "草稿 media_id" }`。
- 返回 `{ errcode, errmsg, publish_id, msg_data_id }`。**errcode=0 只代表发布任务提交成功，不代表已发布完成**；后续可能因原创声明失败、平台审核不通过等失败（官方会向开发者 callback URL 推送 `PUBLISHJOBFINISH` 事件；本插件不接收回调，改用轮询 `freepublish/get`）。
- 错误码：`48001 api unauthorized`、`53503` 草稿未通过发布检查、`53504` 需前往官网使用草稿、`53505` 请手动保存成功后再发表。
- 与「群发消息」区别：发布 = 发表内容生成正式文章（可被搜一搜 / 推荐），不推送给粉丝；群发是另一组接口（`message/mass/*`），本插件不使用，避免非官方手段。
文档：<https://developers.weixin.qq.com/doc/subscription/api/public/api_freepublish_submit.html>

### 6.2 发布状态 `POST /cgi-bin/freepublish/get`

- 请求 `{ "publish_id": "..." }`。
- 返回 `publish_id`、`publish_status`、`article_id`、`article_detail: { count, item: [{ idx, article_url }] }`、`fail_idx`。
- `publish_status`：**0 成功；1 发布中；2 原创失败；3 常规失败；4 平台审核不通过；5 成功后用户删除所有文章；6 成功后系统封禁所有文章**。
- 错误码：`40001`、`40002`、`48001`。
文档：<https://developers.weixin.qq.com/doc/subscription/api/public/api_freepublish_get.html>

### 6.3 已发布列表 `POST /cgi-bin/freepublish/batchget`

请求 `{ offset, count(1–20), no_content }`；返回 `{ total_count, item_count, item: [{ article_id, content: { news_item: [...] }, update_time }] }`。适用于认证账号 / 服务号。
文档：<https://developers.weixin.qq.com/doc/subscription/api/public/api_freepublish_batchget.html>

### 6.4 未纳入本插件的接口

- `freepublish/delete`（删除已发布文章，不可逆）：风险高，任务未要求，首版不提供；需要删除请到公众号后台操作。
- `draft/switch`（草稿箱开关，官方已标废弃）、`newspic` 图片消息、多图文草稿（`articles` 多篇）、商品卡片：首版不提供，聚焦单篇图文投稿。

## 7. 正文 HTML、微信过滤与暗色模式

- **官方对 `content` 的说明**：支持 HTML 标签，必须少于 2 万字符、小于 1MB；**会去除 JS**；正文图片 URL 必须来自 `media/uploadimg`，外部图片 URL 会被过滤。
- **社区经验 / 官方编辑器行为**：公众号编辑器会去掉 `class`、`id`、`<style>` 样式表与外链 CSS，只保留元素内联 `style`；因此本插件要求**样式必须内联**，并在工具校验中把 `class`、`<style>`、`<link>`、`<script>`、事件属性、`javascript:` 链接作为 error 拦截。
- **暗色模式**：微信客户端在系统深色模式下会对公众号文章做自动适配（不是简单反色，但对固定浅色 / 白色背景、纯黑纯白文字、浅灰文字、细线条容易处理不好）。官方有《DarkMode 适配》网页开发文档（`color-scheme` / `prefers-color-scheme` 等），但公众号文章正文并非普通网页，**不能依赖 `<style>` 或媒体查询**，只能用内联样式 + 颜色选择来规避：
  - 正文主体文字**不设置 `color`**，交给微信自动适配亮 / 暗色；
  - 需要强调的局部文字用中等亮度颜色，确保对白底和暗底（约 `#181818`）对比度都 ≥ 3:1（校验工具会计算并警告）；
  - 避免大面积固定纯白背景，引用 / 提示块用半透明底色；深色代码块自带深底浅字。
- **说明**：上述暗色模式表现来自官方文档、公开排版经验与微信客户端观察，**未在本机真机验证**；用户首次试测建议在手机微信里切换暗色模式预览草稿。

文档：<https://developers.weixin.qq.com/doc/subscription/guide/h5/darkmode.html>

## 8. 插件用到的错误码 → 指引（实现见 `src/lib.mjs`）

| errcode | 含义 | 插件给用户 / Bot 的指引 |
|---|---|---|
| 40164 | IP 不在白名单 | 解析 `errmsg` 中的出口 IP，给出后台路径（设置与开发 → 基本配置 / 开发接口管理 → IP 白名单）与 VPN 提醒 |
| 40001 / 40014 / 42001 / 42007 | token 无效 / 过期 | 自动清缓存并 `force_refresh` 重试一次；仍失败提示核对 AppID / AppSecret |
| 40013 / 40125 / 40243 | AppID / AppSecret 无效 / 冻结 | 核对凭据或解冻 AppSecret |
| 48001 | 接口未授权 | 说明 2025-07 权限规则，提示需认证账号 / 服务号，可先存草稿手动发表 |
| 45009 / 45011 | 频率限制 | 稍后重试 / 查看调用额度 |
| 40005 / 40009 | 图片格式 / 大小不符 | 正文 jpg/png <1MB；封面 jpg/png/bmp/gif ≤10MB |
| 40007 | media_id 无效 | 检查草稿 / 封面 ID 是否属于当前公众号 |
| 45166 / 41039 / 40114 | 正文 / 原文链接 / index 无效 | 按提示修正 |
| 53503 / 53504 / 53505 | 发布前检查 / 需官网操作 | 到公众号后台草稿箱处理 |
| -1 | 系统繁忙 | 稍后重试 |
