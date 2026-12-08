# 实研派投稿 API 实测记录

> 记录时间：2026-12-07 / 2026-12-08 · 对应插件版本：0.1.4
>
> **这不是实研派的公开 API**，而是管理后台（<https://admin.shiypai.com>）前端使用的内部接口。
> 没有公开文档、没有版本承诺；平台改版时路径 / 字段可能变化。本文只记录实测到的行为，
> 供插件或其他工具参考。不要把登录令牌、用户手机号等敏感信息写进日志或仓库。

## 1. 基础约定

| 项 | 值 |
|---|---|
| Base URL | `https://admin.shiypai.com/prod/admin/api` |
| 鉴权头 | `Authorization: <token>`（**裸 token，不带 `Bearer` 前缀**） |
| JSON 请求头 | `Content-Type: application/json` |
| 响应包络 | `{"code":0,"msg":"OK","data":...}`；`code === 0` 为成功 |
| 失败 | HTTP 401/403（token 失效 / 无权限）或 `code !== 0`（业务错误，`msg` 可读） |

后台前端把登录令牌存在浏览器 `localStorage` 的 `Authorization` 键里，值是
`{"value":"<token>"}` 形状的 JSON；请求时取 `value` 原文放进 `Authorization` 头。
令牌是管理员级凭据，有效期实测约 7 天。**本文不展开提取步骤**；插件里只把它作为
敏感实例字段保存在本机钥匙串。

所有请求都是同源浏览器请求；服务端（Node）直接调用不存在 CORS 问题。

## 2. 接口一览

| 用途 | 方法与路径 | 关键参数 |
|---|---|---|
| 登录态探测 | `GET /sysUser/current-authorities` | 无 |
| 搜索发布用户 | `GET /member/query` | `searchString`、`pageNum=1`、`pageSize=20` |
| 标签列表 | `GET /tag` | `pageNum=1`、`pageSize=200`、`tagType=2\|3` |
| OSS 直传签名 | `GET /oss/info` | 无 |
| 上传文件 | `POST <oss host>`（multipart） | 见 §4 |
| 发布帖子 | `POST /post/save` | JSON，见 §5 |

## 3. 查询接口

### 3.1 登录态

```http
GET /prod/admin/api/sysUser/current-authorities
Authorization: <token>
```

成功返回 `code: 0`。令牌过期或无效时返回 401/403；用它做投稿前的快速校验。

### 3.2 搜索发布用户

```http
GET /prod/admin/api/member/query?searchString=<昵称/手机号/用户ID>&pageNum=1&pageSize=20
Authorization: <token>
```

`data.list[]` 的关键字段（实测）：

| 字段 | 说明 |
|---|---|
| `id` | 用户 ID，投稿时的 `userId` |
| `nickName` | 昵称 |
| `mobile` | 手机号 |
| `status` | `1` = 正常 |
| `postPermission` | `1` = 可发帖；`0` = 受限 |
| `certified` / `memberType` | 认证 / 会员类型，投稿不依赖 |

**匹配建议**：搜索接口可能做模糊匹配，不能把「只有一个结果」当成命中。投稿前必须用
`id` / 手机号 / 昵称做**精确匹配**；不匹配时让调用方确认，避免把帖子挂到另一个真实
用户名下。用户 ID 必须是正整数。

### 3.3 标签

```http
GET /prod/admin/api/tag?pageNum=1&pageSize=200&tagType=2
Authorization: <token>
```

`data.list[]`：`id`、`tagName`、`tagType`、`sort`、`gmtCreated`、`gmtModified`。

- `tagType`：**首页 = 2，市集 = 3**（与 `publishSite` 对应）。
- 标签名里可能含空格、Tab、emoji（例如 `科研转化\t🔭`），跨系统传递时建议优先用
  `id`，不要依赖名称精确匹配。
- 实测首页标签快照（2026-12-07）：多组学 20、转录调控 25、微生物组 24、基因编辑 23、
  结构生物学 22、免疫微环境 33、生物医工 21。ID 会随平台运营变化，以实时接口为准。

## 4. 图片 / 视频上传（阿里云 OSS 直传）

### 4.1 取签名

```http
GET /prod/admin/api/oss/info
Authorization: <token>
```

`data`：

```json
{
  "accessid": "<OSS AccessKeyId>",
  "policy": "<base64 policy>",
  "signature": "<signature>",
  "dir": "wmshop_temp/",
  "host": "https://shiyanpai.oss-cn-beijing.aliyuncs.com",
  "expire": "1796660666",
  "cdnDomain": "https://shiyanpai.oss-cn-beijing.aliyuncs.com",
  "type": "Aliyun"
}
```

- `expire` 是 Unix 秒；签名过期后重新请求。
- `dir` 是对象前缀；policy 要求 key 以 `wmshop_temp/` 开头。
- policy 允许的 Content-Type（实测）：`image/png`、`image/bmp`、`image/jpeg`、
  `image/jpg`、`image/gif`、`video/mp4`、`application/json`、`image/tiff`、
  `image/webp`、`font/ttf`、`font/otf`；大小 0–20 MB。

### 4.2 上传

```http
POST <oss host>
Content-Type: multipart/form-data; boundary=<自动生成>

name=file
signature=<signature>
OSSAccessKeyId=<accessid>
policy=<policy>
key=<dir><uuid>.<ext>
success_action_status=200
file=<二进制>
```

- 表单字段名与顺序按实测记录；OSS 对顺序不敏感，但字段名必须一致。
- `key` 建议 `wmshop_temp/<uuid>.<ext>`；扩展名与真实文件类型一致。
- 成功返回 HTTP 200（空响应体）。
- 最终文件 URL = `cdnDomain + "/" + key`，例如
  `https://shiyanpai.oss-cn-beijing.aliyuncs.com/wmshop_temp/<uuid>.webp`。
- **上传前应校验文件头**：不要仅凭扩展名 / Content-Type 把任意本机文件传上公开图床。

## 5. 发布帖子

```http
POST /prod/admin/api/post/save
Authorization: <token>
Content-Type: application/json
```

### 5.1 图文 payload（实测成功）

```json
{
  "userId": 123,
  "postType": 1,
  "publishSite": 1,
  "title": "帖子标题（≤255 字）",
  "summary": "帖子简介（≤100 字）",
  "coverImg": "https://shiyanpai.oss-cn-beijing.aliyuncs.com/wmshop_temp/<uuid>.webp",
  "content": "<h1>正文 HTML</h1><p>…</p>",
  "tagIds": "23,21",
  "demands": []
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `userId` | number | 发布用户 ID（`/member/query` 的 `id`） |
| `postType` | number | `1` = 图文，`2` = 视频 |
| `publishSite` | number | `1` = 首页，`2` = 市集 |
| `title` | string | 标题，后台计数器上限 255 |
| `summary` | string | 简介，后台计数器上限 100 |
| `coverImg` | string | 封面图 URL（先上传到 OSS） |
| `content` | string | 正文 HTML（后台富文本编辑器的输出格式） |
| `tagIds` | string | 逗号分隔的标签 ID，如 `"23,21"`；空字符串 `""` 实测可接受 |
| `demands` | array | 图文固定 `[]`；视频需求未实测 |

成功响应：

```json
{"code":0,"msg":"OK","data":984}
```

`data` 是新帖 ID。帖子发布后还要经过平台的敏感词 / 图片审核与人工审核，通过后才在
App 展示；接口返回成功不代表已上线。

### 5.2 正文 HTML

- 后台富文本编辑器提交的是 HTML，实测含 `<h1>`、`<p>`、`<strong>`、`<table>`、
  `<img>`、内联 `style`（对齐 / 颜色 / 字号等）。
- 外部系统生成内容时，建议只输出常规标签并做白名单清洗（脚本、iframe、`on*`、
  `javascript:` 都应移除）；平台侧仍会做自己的审核。
- 正文图片必须是平台可访问的 URL；本机图片先按 §4 上传到 OSS，再把 URL 写入 `<img src>`。

### 5.3 站点与标签组

| 站点 | `publishSite` | 标签接口 `tagType` |
|---|---|---|
| 首页 | `1` | `2` |
| 市集 | `2` | `3` |

切换站点时，标签组随之切换；已选标签 ID 需要按新站点重新映射。

### 5.4 视频帖（仅 UI 观察，payload 未实测）

后台「视频」类型比图文多以下表单项：

- 视频文件上传（上传流程同 §4，Content-Type `video/mp4`）；
- 视频宽（px）、视频高（px）；
- 「需求（选填，一帖最多一条）」：需求说明（≤50 字）、金额说明、需求图片上传。

这些信息预期通过 `postType: 2` 与 `demands` 数组提交；具体 `demands` 元素结构尚未实测，
接入前需要在后台实际发一条视频帖并抓包确认。

## 6. 最小调用示例（Node）

```js
const BASE = 'https://admin.shiypai.com/prod/admin/api';
const token = process.env.SHIYANPAI_TOKEN; // 裸 token

async function api(path, { method = 'GET', body, query } = {}) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: token,
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json();
  if (json.code !== 0) throw new Error(`${json.code}: ${json.msg}`);
  return json.data;
}

// 1) 找用户
const members = await api('/member/query', {
  query: { searchString: '<昵称/手机号/用户ID>', pageNum: 1, pageSize: 20 },
});
// 精确匹配后取 members.list[i].id

// 2) 找标签
const tags = await api('/tag', { query: { pageNum: 1, pageSize: 200, tagType: 2 } });

// 3) 发布
const postId = await api('/post/save', {
  method: 'POST',
  body: {
    userId: 123,
    postType: 1,
    publishSite: 1,
    title: '帖子标题',
    summary: '帖子简介',
    coverImg: 'https://shiyanpai.oss-cn-beijing.aliyuncs.com/wmshop_temp/<uuid>.webp',
    content: '<p>正文</p>',
    tagIds: '23,21',
    demands: [],
  },
});
```

OSS 上传伪代码：

```js
const oss = await api('/oss/info');
const key = `${oss.dir}${crypto.randomUUID()}.webp`;
const form = new FormData();
form.append('name', 'file');
form.append('signature', oss.signature);
form.append('OSSAccessKeyId', oss.accessid);
form.append('policy', oss.policy);
form.append('key', key);
form.append('success_action_status', '200');
form.append('file', new Blob([bytes], { type: 'image/webp' }), 'cover.webp');
const uploaded = await fetch(oss.host, { method: 'POST', body: form });
if (!uploaded.ok) throw new Error(`upload failed: ${uploaded.status}`);
const coverUrl = `${oss.cdnDomain}/${key}`;
```

## 7. 实测记录（取证）

| 时间 | 操作 | 结果 |
|---|---|---|
| 2026-12-07 | 浏览器填写并发布一篇图文（首页） | `code: 0`，新帖 ID 984 |
| 2026-12-07 | 直接调用 `/post/save` 发市集图文 | `code: 0`，新帖 ID 985；列表回读 `publishSite: 2` |
| 2026-12-08 | 直接调用 `/post/save`，`tagIds: ""` | `code: 0`，新帖 ID 988；确认无标签可发布 |

这些 ID 只是当次实测取证，不是固定值；对应测试帖可由后台管理员清理。

## 8. 已知限制与注意事项

- **内部接口**：无公开文档、无版本号；平台升级可能改路径 / 字段 / 校验规则。
- **令牌是管理员凭据**：只放本机密钥链；不要写日志、不要发到对话、不要入库明文。
- **作者匹配必须精确**：搜索接口可能模糊；错误挂到他人名下很难撤销（本文未发现编辑 /
  删除接口）。
- **封面必填**：后台发布要求封面图；建议始终传 `coverImg`，不要依赖正文首图回落。
- **标签 ID 随运营变化**：每次投稿前实时取 `/tag`，不要硬编码。
- **审核异步**：发布成功只代表进入审核队列。
- **视频帖未验证**：`postType: 2` 与 `demands` 的结构需要实际抓包确认后再接。

## 9. 相关实现

- 插件源码：`plugins/shiyanpai-post/src/api.mjs`（请求、上传、作者 / 标签解析）；
- 数据与纯函数：`src/lib.mjs`；
- 正文清洗：`src/sanitize.mjs`；
- 字段说明与预填：`plugin.json` + `src/main.mjs`。
