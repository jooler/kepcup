# 实研派投稿 API 使用记录（App 公开接口）

> 记录时间：2026-12-08 · 对应插件版本：0.2.4（0.2.4 新增 §6「我的发布」；0.2.0 起改用 App 公开接口）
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

## 3. 标签

```http
GET /wechat/tag/list?tagType=2
GET /wechat/tag/list?tagType=3
```

- `tagType=2` 首页帖子标签；`3` 市集帖子标签（`1` 是个人资料的行业类目，投稿不用）。
- `data` 是**数组**（不是分页对象）：`[{ id, tagName, tagType, sort }]`。
- 正式环境当前各 7 个：首页「多组学 / 转录调控 / 微生物组 / 基因编辑 / 结构生物学 / 免疫微环境 /
  生物医工」，市集「科研转化 / 人员招聘 / 试剂与耗材 / 设备及软件 / 二手和共享 / 测试服务 / 定制开发」
  （以接口实时返回为准）。
- 投稿的 `tagIds` 只能来自这里；信息流里的 `tagId` 过滤是**包含匹配**（一条帖可挂多个标签）。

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
- 成功后 URL = `${cdnDomain || host}/${key}`；成功返回 HTTP 200（空响应体）。
- 插件只上传「本机绝对路径 / `data:` URI」的图片与本机 MP4 视频；公网 http(s) 图片原样交给平台
  渲染（避免把本机内网地址当图片 URL 触发 SSRF）。上传前按文件头校验真实类型。

## 5. 投稿

```http
POST /wechat/post/submit
Authorization: <JWT>
Content-Type: application/json
```

Body（`IPostSavePayload`，源码）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `postType` | number | 1 图文 / 2 视频 |
| `publishSite` | number | 1 首页 / 2 市集 |
| `title` | string? | 标题（App 侧上限 255 字） |
| `summary` | string? | 简介（上限 100 字） |
| `coverImg` | string? | 封面 OSS 地址 |
| `videoUrl` | string? | 视频 OSS 地址（视频帖） |
| `videoWidth` / `videoHeight` | number? | 视频显示宽高（正整数像素） |
| `content` | string? | 图文正文 HTML（原样存 `mem_post.content`） |
| `tagIds` | string? | 逗号分隔标签 id；空字符串可接受 |
| `demands` | `IDemandPayload[]` | 需求列表（仅市集帖），`{ img?, amount?, name?, description?, sort? }` |
| `draftId` | number? | 从草稿发布时带上；发布成功后后端删除该草稿 |

要点：

- **没有 `userId`**：发布者由 `Authorization` 决定，恒为当前登录用户。
- 响应 `data` 是新帖 id（`JsonResult<Long>`）：插件解析为 `postId`（`submit_post` 返回值），
  可传给 `list_my_submissions` 的 `post_id` 查询审核状态（见 §6）。
- 提交后进审核：敏感词检测 → 人工审核，通过后才在 App 展示。
- 视频帖 `content` 为空，正文说明放 `summary`；封面必须显式提供（不会自动截帧）。
- 写操作请用测试环境（`SHIYANPAI_API_BASE` 覆盖）或 mock，不要反复用真实账号刷内容。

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
| `tagNames` | string | 标签名称快照，**逗号分隔**（如 `"多组学,转录调控"`） |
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
  `rejectReason`、`rePublishable`、`tagNames`、`coverImg`、`videoUrl`、`gmtCreated`、`publishTime`、
  `readCount`、`likeCount`、`commentCount`、`collectCount`；其中 `postType` 输出「图文 / 视频」、
  `site` 输出「首页 / 市集」、`tagNames` 拆成数组、空 `rejectReason` 归一为 `null`。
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
- **封面必填**：图文与视频帖都要求封面；插件不做正文首图回落。
- **标签随运营变化**：每次投稿前实时取 `/tag/list`，不要硬编码 ID。
- **审核异步**：提交成功只代表进入审核队列；用 `list_my_submissions`（`GET /wechat/post/mine`）查询结果。
- **视频实测范围**：`postType: 2` 的字段来自 APK 源码与桌面端口径；OSS 侧 20MB 上限已实测。
