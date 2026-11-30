---
name: mineru-api
description: 调用 MinerU 官方云端 API（mineru.net）解析 PDF、扫描件、图片、Word、PPT、Excel、HTML 并输出 Markdown：表格、公式、OCR 高保真。无需本机安装 MinerU CLI 或 Python 模型环境：≤20 页轻量解析免 Token；用户已提供 API Token 时优先精准解析（>20 页必需，Key 失效自动回退轻量）。用户说「用 MinerU 云端解析」「免安装把 PDF 转 Markdown」等时使用。注意：解析会把文档上传到 mineru.net 云端，涉密文档先征得用户同意。
---

# MinerU 云端解析（mineru.net API）

MinerU 官方云端 API 把文档解析成 Markdown，不需要在本机安装 MinerU CLI 或 Python 模型环境。适合：本机没有安装 MinerU、文档需要表格 / 公式 / OCR 高保真还原、或用户明确要求云端解析。

**解析 = 上传。** 文档会被上传到 mineru.net 并在云端处理。涉及敏感、机密、法律、医疗、财务或个人隐私内容时，先向用户确认；用户不同意就改用本地工具（如 MinerU 本地 CLI 技能或 pdf 技能）。

## 两套 API 怎么选

| | 轻量解析 API | 精准解析 API |
|---|---|---|
| 鉴权 | 免 Token（IP 限频防滥用） | 需要 API Token（Bearer） |
| 页数上限 | 20 页 | 200 页 |
| 文件大小 | ≤10MB | ≤200MB |
| 输出 | 单个 Markdown 文件 | zip：`full.md` + 图片 + 布局 JSON |
| 模型 | 固定 pipeline 轻量模型，表格 / 公式识别禁用；Word/PPT 走 Office 原生解析 | `vlm`（推荐）/ `pipeline` / `MinerU-HTML`（仅 HTML） |
| 适用 | 预览、快速取正文（≤20 页 / ≤10MB） | 正式阅读、表格公式复杂的难文档 |

选路规则：

- **用户已在对话中提供 API Token**：优先走精准 API——质量更好、表格 / 公式可用，也不受 20 页 / 10MB 限制；Token 鉴权失败按下方「Token 失效的降级」回退轻量 API。
- **未提供 Token**：直接走轻量 API，不要为了询问 Token 打断能完成的解析；文档超 20 页 / 超 10MB（错误码 `-30003` / `-30001`）或用户要求高精度、表格公式质量时，按上文「网络与 Token」向用户索取 Token——拿到后改走精准 API，同一会话内的后续解析沿用。

## 网络与 Token

- 调用前确认网络可达 `mineru.net`。请求被沙箱网络策略拦截时，用 `request_network` 申请放行，或请用户把 `mineru.net` 加入白名单。
- API Token 由用户在 mineru.net「API 管理」页面创建，请求头格式 `Authorization: Bearer <token>`。
- **Token 由宿主注入为环境变量 `MINERU_TOKEN`**：用户在插件设置页（扩展中心 → 已安装 → 本插件 → 卡片「管理」→ 设置页）保存后，启用本插件的 Bot 任务里 `$MINERU_TOKEN` 即有值。命令里直接引用 `$MINERU_TOKEN`，**不要请用户在对话里粘贴**——值不进模型上下文，任何输出回显都会被宿主脱敏为 `[REDACTED]`。
- 任务里 `$MINERU_TOKEN` 为空时：引导用户到插件设置页保存 / 更新 Token（或先去 mineru.net「API 管理」创建），保存后**新任务**即可取到，然后重试。不要猜测、不要编造；用户坚持在对话里提供时才用兜底（当次命令内 `export` 使用完即弃），并说明粘贴内容会留在会话记录里。
- 官方没有提供 Token 校验 / 额度查询端点，Token 是否有效只能在真实调用中发现（剩余额度在官网「API 管理」页面查看）；不要预先探测。
- 不要把 Token 写入文件、不要在最终回复里回显；无需 `printenv` / `echo $MINERU_TOKEN`（输出会被打码，没有信息量）。

## 轻量解析（免 Token）

### 本地文件（签名上传，一次一个文件）

```bash
# 1) 创建任务：拿 task_id 与签名上传地址 file_url
curl -s -X POST 'https://mineru.net/api/v1/agent/parse/file' \
  -H 'Content-Type: application/json' \
  -d '{"file_name":"report.pdf","language":"ch"}'

# 2) PUT 上传文件（上传完成后自动开始解析）
#    ⚠️ curl 会给 --data-binary 默认附加 Content-Type，破坏 OSS 预签名
#    （403 SignatureDoesNotMatch）——必须用空值头 `-H 'Content-Type:'` 移除；
#    确认返回 2xx 再进入轮询，2xx 以外的响应不要当作解析失败处理。
curl -s -X PUT '<file_url>' -H 'Content-Type:' --data-binary @report.pdf -w '\nHTTP %{http_code}\n'

# 3) 轮询结果（见「轮询与状态」）
curl -s 'https://mineru.net/api/v1/agent/parse/<task_id>'

# 4) state=done 后下载 Markdown（<markdown_url> 来自上一步）
curl -sL '<markdown_url>' -o report.md
```

### URL 解析

```bash
curl -s -X POST 'https://mineru.net/api/v1/agent/parse/url' \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/doc.pdf","language":"ch"}'
```

之后同样轮询 `<task_id>`。注意：因网络限制，github、aws 等国外 URL 可能超时。

可选参数（与 `file_name` / `url` 并列）：`language`（默认 `ch`）、`page_range`（如 `"1-10"`）、`is_ocr`；`enable_table` / `enable_formula` 虽出现在文档参数示例里，但轻量模型固定禁用表格 / 公式识别，传了也不生效。表格 / 公式要求高时直接换精准 API。

## 精准解析（需 Token）

本地文件必须走「申请上传链接 → PUT 上传 → 自动提交」流程（`/api/v4/extract/task` 只接受 URL，不支持文件直传）：

```bash
# 0) Token 由宿主注入为环境变量（用户在插件设置页保存即生效）；未设置时先引导用户保存
: "${MINERU_TOKEN:?未设置 MINERU_TOKEN——请用户在插件设置页保存 API Token，新任务生效后重试}"

# 1) 申请上传链接（≤50 个文件/次，链接 24 小时有效；返回 batch_id 与 file_urls）
curl -s -X POST 'https://mineru.net/api/v4/file-urls/batch' \
  -H "Authorization: Bearer $MINERU_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"files":[{"name":"report.pdf"}],"model_version":"vlm"}'

# 2) 按顺序 PUT 每个文件（上传完成后系统自动提交解析任务）
#    ⚠️ 官方说「无须设置 Content-Type」，但 curl 会给 --data-binary 默认附加
#    Content-Type，破坏 OSS 预签名（403 SignatureDoesNotMatch）——用空值头
#    `-H 'Content-Type:'` 移除；确认返回 2xx 再轮询批量结果。
curl -s -X PUT '<file_url>' -H 'Content-Type:' --data-binary @report.pdf -w '\nHTTP %{http_code}\n'

# 3) 轮询批量结果
curl -s 'https://mineru.net/api/v4/extract-results/batch/<batch_id>' \
  -H "Authorization: Bearer $MINERU_TOKEN"

# 4) state=done 后下载并解压结果 zip
curl -sL '<full_zip_url>' -o mineru-result.zip && unzip -o mineru-result.zip -d mineru-result
```

远端 URL 文件改用任务接口（结果查询接口相同）：

- 单文件：`POST https://mineru.net/api/v4/extract/task`，body `{"url":"…","model_version":"vlm"}` → 返回 `task_id`，轮询 `GET /api/v4/extract/task/<task_id>`。
- 批量：`POST https://mineru.net/api/v4/extract/task/batch`，body `{"files":[{"url":"…"}],"model_version":"vlm"}` → 返回 `batch_id`，轮询 `GET /api/v4/extract-results/batch/<batch_id>`。

`model_version` 选择：`vlm`（推荐，复杂版式 / 表格 / 公式效果好）、`pipeline`（经典流水线）、`MinerU-HTML`（仅 HTML 输入）。每个账号每天前 1000 页享最高优先级，超出部分优先级降低。

精准 API 支持按页解析：请求里加 `page_ranges`（逗号分隔，如 `"2,4-6"` 取第 2、4–6 页；`"2--2"` 表示到倒数第二页）。URL 内容在服务端有缓存：结果可疑时加 `"no_cache":true` 绕过缓存重试。

## 轮询与状态

- 间隔 5 秒轮询；轻量 API / ≤20 页最多等约 5 分钟，精准 API / ≤200 页最多等约 15 分钟。
- `state` 取值：`waiting-file`（等待上传）/ `uploading` / `pending`（排队）/ `running`（解析中，精准 API 带 `extract_progress`）/ `converting`（格式转换中）/ `done` / `failed`。
- 超时不要无限轮询：把 `task_id` / `batch_id` 告诉用户，稍后可用同一查询接口再取结果。
- 上传环节的 403 `SignatureDoesNotMatch` 是**签名不匹配**，不是权限问题：九成是 PUT 时 curl 默认附加了 Content-Type——按「上传」步骤用空值头 `-H 'Content-Type:'` 重新上传。
- `failed` 或异常时按返回处理，不要编造解析结果：
  - `-30001`：超轻量 10MB 大小上限 → 换精准 API，或压缩 / 拆分文件。
  - `-30002`：轻量接口不支持该文件类型 → 换精准 API。
  - `-30003`：超轻量 20 页上限 → 换精准 API，或让用户指定 ≤20 页的 `page_range` 重试。
  - `-30004`：请求参数错误 → 检查必填参数后重试。
  - `-60010`：`parsing failed`——**不一定是解析侧故障**：上传环节失败（典型：PUT 未带空值 `Content-Type:` 头被 OSS 以 403 SignatureDoesNotMatch 拒绝、文件被截断）也会落到这个码。先确认上传 PUT 已返回 2xx：没确认就带上 `-H 'Content-Type:'` 重新上传再轮询；确认上传成功仍 failed 才按解析失败处理。
  - HTTP 429：轻量 API IP 限频 → 等 1 分钟重试一次，再失败就如实告知。
  - HTTP 4xx / 响应 `code` 非 0：按 `msg` 判断；Token / 鉴权类失败（401 / 403 / invalid token / 未授权）按下方「Token 失效的降级」处理，其余按 `msg` 给出建议。
  - 其他 `err_msg`：如实转述并给出下一步建议。

### Token 失效的降级

精准解析返回 401 / 403，或响应 `code` 非 0 且 `msg` 指向 Token / 鉴权失败（如 invalid token、未授权）时：

1. **先向用户明确报告**：「Token 无效或已失效，请到 mineru.net『API 管理』检查或重建」——不要静默换通道，也不要反复重试同一 Token。
2. **随后降级到免 Token 的轻量 API 继续尝试**：
   - 文档 ≤20 页且 ≤10MB：改走轻量流程完成解析，交付时注明「本次由轻量解析完成，表格 / 公式质量低于精准解析」。
   - 文档 >20 页或 >10MB：轻量 API 无法承接，如实告知需要有效 Token 才能继续；可建议「重建 Token 后重试」或「用 `page_range` 分段（每段 ≤20 页且 ≤10MB）的轻量低质量方案」，等用户选择。
3. 降级只影响解析通道，隐私边界不变（都是上传 mineru.net 云端，本次任务的上传同意已给出），但报告里要说明本次实际使用的通道与质量差异。

## 输出处理

- 轻量 API：下载 `markdown_url` 得到单个 Markdown 文件，直接读它回答。
- 精准 API：zip 解压后正文在 `full.md`（同目录 `images/` 是它引用的图片）。读 `full.md` 回答；需要看图时按 Markdown 里的相对路径引用 `images/` 下文件。
- 引用时用 Markdown 自带的标题 / 章节结构说明出处；本技能没有本地 MinerU 的 `doc:…` 定位符，不要编造。
- 结果文件落到当前工作区；不要删除用户源文件，zip 与解压产物按用户要求保留或清理。

## 与本地 MinerU 技能的分工

- 用户同时启用了 MinerU 本地 CLI 技能：涉密 / 隐私文档默认走本地；本技能仅在用户同意上传、或本机无法解析（未安装、硬件不足）时使用。
- 不要把「本地解析失败」自动升级为「云端上传」——上传永远先问用户。
