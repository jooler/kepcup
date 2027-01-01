# dashscope-t2i（Qwen-Image 文生图，D125 执行型插件）

**执行型官方插件**（形态 B，[61 号设计 §2](../../docs/design/61-plugin-runtime-platform.md)）：
manifest 带 `runtime` 段、包内带打包后的 JS（`dist/main.js`），由宿主 PluginHost 以子进程
按 IPC 协议执行。能力条目是 `image`，**不填 `engine`**——条目解析落到托管适配器
（HostedAdapter），协议在插件内自带实现。

当前提供两条模型条目（同一插件、同一协议）：

| 条目 id | model | 说明 |
|---|---|---|
| `qwen-image-3-5` | `qwen-image-3.5` | **推荐**。文生图 / 图像编辑（最多 10 张参考图），支持持续编辑与 RGBA 透明底输出；不支持负向提示词。 |
| `qwen-image-3` | `qwen-image-3.0` | 旧项目兼容条目（保留原 id 与参数）；3.0 系列最多 3 张参考图，支持负向提示词。 |

官方文档：
- 模型概览：<https://docs.bailian.console.aliyun.com/zh/model-studio/qwen-image-3-5>
- 图像生成与编辑 API 参考：<https://docs.bailian.console.aliyun.com/zh/model-studio/qwen-image-generation-and-editing-api-reference>

> 官方文档现把千问图像 3.5 / 3.0 / 2.1 系列统一到《图像生成与编辑 API 参考》，提供
> OpenAI 兼容、DashScope 同步（推荐）与 DashScope 异步三种调用方式。本插件沿用原有的
> **DashScope 异步**协议（`image-generation/generation` + `GET /api/v1/tasks/{id}`），
> 文档明确支持 qwen-image-3.5；选异步的理由与旧版一致（见下）。

## 协议

- 提交：`POST https://dashscope.aliyuncs.com/api/v1/services/aigc/image-generation/generation`
  - 头：`Authorization: Bearer <apiKey>`、`Content-Type: application/json`、`X-DashScope-Async: enable`
  - 体：`{ model, input: { messages: [{ role: 'user', content: [{ image }…, { text }] }] }, parameters }`
  - 纯文生图只放 `text`；带参考图（`images`）即编辑。参考图上限：3.5 / 2.1 系列 10 张，
    3.0 系列 3 张（插件本地校验）。
  - 返回 `output.task_id`（秒级，不等出图）。
- 轮询：`GET /api/v1/tasks/{task_id}`，3s 间隔；`PENDING / RUNNING` 继续，`SUCCEEDED` 取
  `output.choices[].message.content[].image`（聚合全部 choice，跳过 `finish_reason` 存在
  且非 `stop` 的项；PNG 直链；厂商任务数据含 URL 保留 24h，应用会立即下载并落附件），
  `FAILED / CANCELED / UNKNOWN` 映射错误。
- **为什么异步而非同步**：同步接口要求单条 HTTP 连接挂到出图完成（含 `prompt_extend`
  常 60s+），任何网络抖动 / 代理超时都会让整次调用失败，且无法上报阶段或响应取消；
  异步提交是秒级短请求，轮询失败可重试，进度与取消都有自然的介入点。
- 进度：提交 → `submitting`；排队 → `queued`；生成中 → `generating`（百分比估算）；
  成功 → `downloading`（100%）。SDK / 宿主各限速 1 次/秒。
- 取消：`host.signal` abort 后在轮询间隙（或在途请求竞速）尽快返回，**不调用删除接口**
  （服务端任务自然过期）。
- 超时：单次网络请求由插件声明 `timeoutMs: 30_000`；整个调用由清单
  `runtime.timeouts['media.generateImage'] = 300000`（5 分钟）声明——**宿主只钳制上限
  （15 分钟），不用固定值干涉插件**。插件自设等待上限 285s（留 15s 回传结果）。
- 错误映射（按状态码分派、只在对应状态上按词细分）：401 → `PROVIDER_AUTH_FAILED`；
  402 / 403+配额词 → `PROVIDER_QUOTA`；429 → 限流词为 `PROVIDER_RATE_LIMITED`、纯配额词
  为 `PROVIDER_QUOTA`；其余 4xx 命中明确鉴权词（如 400 `InvalidApiKey`）→
  `PROVIDER_AUTH_FAILED`，其余 4xx（含 400 `InvalidParameter`，如 `prompt exceeds 4500 tokens`
  这类长度提示不算额度不足）/ 5xx → `PROVIDER_UNAVAILABLE`；`url error` 附带「本端点
  接受哪些 qwen-image 模型」指引；错误文本先脱敏（出现的 API Key 替换为 `[REDACTED]`）
  再截断（少于 8 字符的 Key 不替换）。
- 产物只返回厂商 URL：**下载落附件一律在 core 侧**（61 §3.2）。
- model 可由条目 `params.model` 覆盖（在售 id 更替时改清单即可，无需改代码）。

## 参数

条目 `params` 与工具显式传参合并（显式优先）。合法值与限制按 3.5 官方文档：

| 参数 | 适用 | 说明 |
|---|---|---|
| `size` | 全部 | `宽*高`（`宽x高` 也接受）；像素总面积 512*512–2048*2048，宽高比 ≤ 8:1；`auto` = 省略 `size` 由模型自选。默认 `1024*1024`。 |
| `n` | 全部 | 输出张数，1–6 整数；默认 1。 |
| `prompt_extend` | 全部 | 提示词智能改写，默认 `true`。 |
| `prompt_extend_mode` | 3.5 默认 `agent`；3.0 / 2.1 默认 `direct` | `direct`（DPE）/ `agent`（APE）。3.0 / 2.1 系列图像编辑时不支持 `agent`（插件本地拒绝）。 |
| `enable_thinking` | 3.5（全部） | 改写时开启思考，默认 `true`；仅在 `prompt_extend=true` 生效，会增加耗时。 |
| `consistent_edit` | 仅 3.5 | 持续编辑；需至少 1 张参考图，与 `force_rgba` 互斥；仅当值为 `true` 时下发，非 3.5 条目传入（含 `false`）即本地拒绝。 |
| `force_rgba` | 仅 3.5 | 强制输出带 Alpha 通道的 RGBA PNG；与 `consistent_edit` 互斥；仅当值为 `true` 时下发，非 3.5 条目传入（含 `false`）即本地拒绝。 |
| `watermark` | 全部 | 可见水印，默认 `false`。 |
| `seed` | 全部 | 0–2147483647。 |
| `negativePrompt` | 仅 3.0 系列 | 工具字段名 `negativePrompt`（对应上游请求体的 `negative_prompt`）；3.5 / 2.1 等其它模型不支持，传入会被**忽略并记 warn**，不会下发。 |

- 3.5 条目默认参数：`size=1024*1024`、`n=1`、`prompt_extend=true`、
  `prompt_extend_mode=agent`、`enable_thinking=true`、`watermark=false`。
- 3.0 旧条目默认参数保持原样：`size=1024*1024`、`n=1`、`prompt_extend=true`、`watermark=false`。
- 参数不合法（n / size / seed / 参考图张数 / 互斥组合等）在本地直接报错，不发网络请求。
- 官方文档里 3.5 还有 `response_format`：DashScope 同步接口支持 `url` / `b64_json`，
  **异步接口仅支持 `url`**（设 `b64_json` 会 `InvalidParameter`）；本插件走异步固定用
  `url`（由 core 侧下载落附件），不开放该参数。

## 布局

```
plugin.json      清单：runtime（entry / hostApi / network.allow / instanceFields.apiKey）
                 + instances ['capability-model'] + 两条 image 条目（3.5 / 3.0）
package.json     仅声明 "type": "module"（Node 据此把 dist/main.js 按 ESM 加载）
src/main.ts      插件源码（definePlugin + runPluginRuntime + host.net.fetch）
test/            端到端测试（fork 真实 dist/main.js，mock host-api 的 net.fetch）
build.mjs        esbuild 单文件 ESM 打包（复用 apps/desktop 的 esbuild）
icon.svg         插件图标
.kepcup-ignore   打包排除 build.mjs / src / test / tsconfig.json（发布包只带运行时产物）
```

## 构建、测试与校验

```bash
node plugins/dashscope-t2i/build.mjs
node node_modules/typescript/bin/tsc -p plugins/dashscope-t2i/tsconfig.json
node --test plugins/dashscope-t2i/test/dashscope-t2i.test.mjs
node packages/app-validator/dist/cli.js validate plugins/dashscope-t2i
node scripts/scan-plugin-runtime.mjs --dir plugins/dashscope-t2i
```

- `dist/` 不入库（根 `.gitignore` 的 `dist/` 规则）；测试与打包前先跑 `build.mjs`。
- 静态扫描（市场 CI 钩子）对执行型包 fail 即不出包；本插件实测输出 `WARN`（2 条来自
  SDK 自带字符串，非本插件代码，exit 0，可正常出包）。

## 配置

安装后在插件详情「账号实例」添加账号并填入百炼 API Key（`apiKey`，`sensitive`），
再到 Bot 详情展开插件卡片勾选「百炼 Qwen-Image 3.5（文生图）」条目（旧项目可继续
勾选 3.0 条目）。API Key 只保存在本机 secrets，调用时经 `invoke.context.credentials`
注入插件进程（不落盘、不入日志）。

## 备注

- `engines.kepcup` 固定为 `>=0.5.14`（应用最低版本），**不随插件版本号抬高**——否则
  当前 0.5.x 应用会因 `PLUGIN_INCOMPATIBLE` 装不上；dev / test 应用（版本 `0.0.0*`）
  完全跳过该检查。
- 官方 3.0 / 3.5 共用同一异步端点；官方文档仍列出 `qwen-image-3.5`、`qwen-image-3.0-pro`、
  `qwen-image-3.0`、`qwen-image-2.1-pro`、`qwen-image-2.1-turbo`。`wan` 文生图（`wanx*`）、
  视频模型（`*t2v`）与 `z-image-turbo`（独立插件 `dashscope-z-image`，同步端点）不能用于
  本端点。
- 定位：与内置 `dashscope` 引擎使用同一厂商与 qwen-image 模型，但内置引擎走同步
  `multimodal-generation`，本插件走异步提交 + 轮询（`image-generation/generation` +
  `GET /api/v1/tasks/{id}`）。
