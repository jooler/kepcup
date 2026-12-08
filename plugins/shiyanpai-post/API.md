# 实研派投稿 API 使用记录（App 公开接口）

> 记录时间：2026-12-08 · 对应插件版本：0.2.0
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
- 响应 `data` App 未消费（源码未声明结构）：不要依赖它取帖子 ID，审核状态请查 `GET /wechat/post/mine`。
- 提交后进审核：敏感词检测 → 人工审核，通过后才在 App 展示。
- 视频帖 `content` 为空，正文说明放 `summary`；封面必须显式提供（不会自动截帧）。
- 写操作请用测试环境（`SHIYANPAI_API_BASE` 覆盖）或 mock，不要反复用真实账号刷内容。

## 6. 插件本地的凭据文件

- 目录：`{KEPCUP_HOME:-~/.kepcup}/plugin-data/io.kepcup/shiyanpai-post/`（目录 0700）。
- 文件：`session-<sha256(手机号) 前 24 位>.json`（0600，原子写入）：
  `{ version, token, savedAt, account }`。**不保存手机号**；手机号来自条目表单。
- `SHIYANPAI_STATE_DIR` 可覆盖目录（测试 / 联调）；`SHIYANPAI_API_BASE` 可覆盖接口地址。
- 宿主卸载插件时会清理该插件数据目录（`plugin-data/{ns}/{name}`）。

## 7. 已知限制与注意事项

- **内部接口**：无公开文档、无版本承诺；平台升级可能改路径 / 字段 / 校验规则。
- **凭据是账号身份**：只保存在本机插件数据目录（0600），不要写日志、不要发到对话、不要入库明文。
- **发布者不可指定**：没有「替别人发帖」的能力；需要换账号就换条目里的手机号并重新登录。
- **封面必填**：图文与视频帖都要求封面；插件不做正文首图回落。
- **标签随运营变化**：每次投稿前实时取 `/tag/list`，不要硬编码 ID。
- **审核异步**：提交成功只代表进入审核队列。
- **视频实测范围**：`postType: 2` 的字段来自 APK 源码与桌面端口径；OSS 侧 20MB 上限已实测。
