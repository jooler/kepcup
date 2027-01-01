# dashscope-z-image（Z-Image Turbo 文生图，D125 执行型插件）

阿里云百炼 **Z-Image Turbo**（`z-image-turbo`）文生图的执行型官方插件（形态 B，
[61 号设计 §2](../../docs/design/61-plugin-runtime-platform.md)）：manifest 带 `runtime` 段、
包内带打包后的 JS（`dist/main.js`），由宿主 PluginHost 以子进程按 IPC 协议执行。能力条目是
`image`，**不填 `engine`**——条目解析落到托管适配器（HostedAdapter），协议在插件内自带实现。

参考实现：`plugins/dashscope-t2i`（Qwen-Image 文生图，同为 D125 执行型插件）。

官方文档：
- 模型概览：<https://docs.bailian.console.aliyun.com/zh/model-studio/z-image-turbo>
- API 参考：<https://docs.bailian.console.aliyun.com/zh/model-studio/z-image-api-reference>

## 协议（官方《Z-Image API参考》DashScope HTTP 同步调用）

- 请求：`POST https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation`
  - 头：`Authorization: Bearer <apiKey>`、`Content-Type: application/json`
  - 体：
    ```json
    {
      "model": "z-image-turbo",
      "input": { "messages": [{ "role": "user", "content": [{ "text": "……" }] }] },
      "parameters": { "size": "1024*1024", "prompt_extend": false, "seed": 42 }
    }
    ```
  - 响应：`output.choices[].message.content[].image`（聚合全部 choice，跳过 `finish_reason`
    存在且非 `stop` 的项；PNG 直链；链接与任务数据保留 **24 小时**，应用会立即下载并落
    附件；不支持 Base64 输出）。
- 同步接口，没有异步任务 / 轮询；`timeouts['media.generateImage'] = 300000`，
  单次网络请求 `timeoutMs = 240_000`（同步出图，给 `prompt_extend` 思考留足时间）。
- 进度：提交 `submitting`；完成后 `downloading`（100%）。SDK / 宿主限速 1 次/秒，快速
  响应时可能只看到 `submitting`。
- 取消：`host.signal` abort 立即返回「调用已取消」（与在途请求竞速），不重试、不补发。
- 错误映射（按状态码分派）：401 → `PROVIDER_AUTH_FAILED`；402 / 403+配额词 →
  `PROVIDER_QUOTA`；429 → 限流词为 `PROVIDER_RATE_LIMITED`、纯配额词为 `PROVIDER_QUOTA`；
  其余 4xx 命中明确鉴权词（如 400 `InvalidApiKey`）→ `PROVIDER_AUTH_FAILED`，其余 4xx
  （含 400 `InvalidParameter`，如 `prompt exceeds 800 characters` 不算额度不足）/ 5xx →
  `PROVIDER_UNAVAILABLE`；model 相关错误附可用模型 `z-image-turbo`；错误文本先脱敏
  （出现的 API Key 替换为 `[REDACTED]`）再截断（少于 8 字符的 Key 不替换）。

### 官方唯一模型与能力边界

- 模型：**只有 `z-image-turbo`**（条目 `model` 固定为该 id；仍允许 `params.model` 覆盖，
  用于将来同族 id 更替，格式校验 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`）。
- **仅文生图**：固定生成 1 张 PNG；不支持参考图 / 图像编辑，不支持负向提示词、水印参数；
  API 也没有步数（steps）参数，条目里写 `steps` 等未知键会被忽略。
- 支持参数（严格按官方文档）：
  - `size`：`宽*高`（`宽x高` 也接受并归一为 `*`），总像素 512*512–2048*2048；官方默认
    `1024*1536`，推荐总像素 1024*1024–1536*1536（如 1:1 `1024*1024`、2:3 `832*1248`、
    3:4 `864*1152`、4:3 `1152*864`、16:9 `1280*720`、9:16 `720*1280`、21:9 `1344*576`）。
    本插件条目默认 `1024*1024`。
  - `prompt_extend`：默认 `false`；开启后模型输出优化提示词与思考过程，响应更慢，官方按
    「图片生成（思考）」档计费（约标准档 2 倍）。
  - `seed`：整数 0–2147483647。
- 提示词：中英文，官方长度上限 800 字符（超出由服务端截断）。
- 参数不合法（images / n≠1 / negativePrompt / size 越界 / seed 越界 / 非法 model）在本地直接
  报错，不发网络请求。
- 官方文档以业务空间专属域名 `https://{WorkspaceId}.{region}.maas.aliyuncs.com` 为例，同时
  说明现有域名 `https://dashscope.aliyuncs.com`（新加坡 `dashscope-intl.aliyuncs.com`）仍可
  正常使用；本插件与 `dashscope-t2i` 同构，只需 API Key，走 `dashscope.aliyuncs.com`
  （北京 / 中国站账号）。

## 布局

```
plugin.json      清单：runtime（entry / hostApi / network.allow / timeouts / instanceFields.apiKey）
                 + instances ['capability-model'] + 一条 image 条目（z-image-turbo）
package.json     仅声明 "type": "module"（Node 据此把 dist/main.js 按 ESM 加载）
src/main.ts      插件源码（definePlugin + runPluginRuntime + host.net.fetch）
test/            端到端测试（fork 真实 dist/main.js，mock host-api 的 net.fetch）
build.mjs        esbuild 单文件 ESM 打包（复用 apps/desktop 的 esbuild）
icon.svg         插件图标
.kepcup-ignore   打包排除 build.mjs / src / test / tsconfig.json（发布包只带运行时产物）
```

## 构建、测试与校验

```bash
node plugins/dashscope-z-image/build.mjs
node node_modules/typescript/bin/tsc -p plugins/dashscope-z-image/tsconfig.json
node --test plugins/dashscope-z-image/test/dashscope-z-image.test.mjs
node packages/app-validator/dist/cli.js validate plugins/dashscope-z-image
node scripts/scan-plugin-runtime.mjs --dir plugins/dashscope-z-image
```

## 配置

安装后在插件详情「账号实例」添加账号并填入百炼 API Key（`apiKey`，`sensitive`），
再到 Bot 详情展开插件卡片勾选「百炼 Z-Image Turbo（文生图）」条目。API Key 只保存在
本机 secrets，调用时经 `invoke.context.credentials` 注入插件进程（不落盘、不入日志）。

- `engines.kepcup` 与 `dashscope-t2i` 一致固定为 `>=0.5.14`（应用最低版本），不随插件
  版本号抬高。
- 多条账号实例可添加；实例间的 API Key 按 `ctx.credentials` 隔离，互不影响。
