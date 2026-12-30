# dashscope-video（HappyWan 视频生成，D125 执行型插件）

阿里云百炼 **HappyWan** 全能参考视频生成模型（`happywan` / `happywan-prime`）的
执行型官方插件（形态 B，[61 号设计 §2](../../docs/design/61-plugin-runtime-platform.md)）：
manifest 带 `runtime` 段、包内带打包后的 JS（`dist/main.js`），由宿主 PluginHost 以子进程
按 IPC 协议执行。能力条目是 `video`，**不填 `engine`**——条目解析落到托管适配器
（HostedAdapter），`submitVideo / videoStatus / cancelVideo` 三方法在插件内实现。

参考实现：`plugins/dashscope-t2i`（Qwen-Image 3.0 文生图，同为 D125 执行型插件）。
官方文档：<https://docs.bailian.console.aliyun.com/zh/model-studio/happywan-video-generation-api-reference>。

## 协议（官方 HappyWan 视频生成 API）

> **只能走业务空间专属域名**：`https://{WorkspaceId}.{region}.maas.aliyuncs.com`，
> **不支持** `dashscope.aliyuncs.com`。模型、Endpoint、API Key 与业务空间必须属于同一
> 地域；跨地域调用会失败。插件因此要求实例填写 **业务空间 ID + 地域**（除 API Key 外）。

- 提交：`POST /api/v1/services/aigc/video-generation/video-synthesis`
  - 头：`Authorization: Bearer <apiKey>`、`Content-Type: application/json`、
    `X-DashScope-Async: enable`
  - 体：
    ```json
    {
      "model": "happywan",
      "input": { "prompt": "…" },
      "parameters": {
        "reference_task_type": "auto",
        "resolution": "720P",
        "ratio": "adaptive",
        "duration": 5,
        "audio": true,
        "output_format": "mp4",
        "watermark": false,
        "return_last_frame": false
      }
    }
    ```
  - 返回 `output.task_id`（秒级，不等成片）；任务与视频 URL 均保留 **24 小时**。
- 轮询：`GET /api/v1/tasks/{task_id}`（`task_id` 会 `encodeURIComponent`）
  - `PENDING` → `queued`；`RUNNING` → `running`；
    `SUCCEEDED` → 取 `output.video_url` → `succeeded`；
    `FAILED`（`output.message` / `output.code`）/ `CANCELED` / `UNKNOWN` → `failed`。
- 取消：`POST /api/v1/tasks/{task_id}/cancel`——**仅 `PENDING` 状态可取消**，
  其它状态官方返回 `400 UnsupportedOperation`（插件转成可读中文提示）。
- 视频 URL / 任务查询有效期 24 小时；**下载落附件一律在 core 侧**（61 §3.2），
  插件只返回厂商 URL（`generate_video` 工具拿到 `succeeded` 后立即下载并落盘）。

### 支持的模型与参数

- 模型：`happywan`（标准版）、`happywan-prime`（优速版，额外支持 4K 与 HDR）；
  美国（弗吉尼亚）地域为 `happywan-prime-us`（可在条目 `params.model` 覆盖）。
- `input.media`（按 `type`）：`first_frame`（≤1）、`last_frame`（≤1）、
  `reference_image`（≤50）、`reference_video`（≤10）、`reference_audio`（≤10），
  合计 ≤70；`first_frame` / `last_frame` 与 `reference_*` 互斥。
- `parameters`：
  - `reference_task_type`：`auto`（默认，文生 / 图生 / 参考自动识别）、`reference`、
    `edit`（需 `reference_video`，官方要求 `ratio=adaptive`、`duration=-1`——插件自动
    满足并记 warn 日志）、`extend`（仅 `reference_video`，`ratio` 强制 `adaptive`）。
  - `resolution`：`480P` / `720P` / `1080P` / `4K`（4K 仅 `happywan-prime*`）。
  - `ratio`：`adaptive`（默认）/ `21:9` / `16:9` / `4:3` / `1:1` / `3:4` / `9:16`；
    4K 另支持 `UHD`（16:9）/ `DCI`（17:9）。
  - `duration`：2–45 秒整数，或 `-1`（智能时长，官方默认）。
  - `audio`（默认 `true`）、`watermark`（默认 `false`）、`output_format`（`mp4` / `mov`）、
    `return_last_frame`（默认 `false`）、`dynamic_range`（`sdr` / `hdr`，`hdr` 仅 4K）。
- 参数优先级：工具显式传参（wire params）> 条目 `params` 默认值 > 插件内置默认值。
  未知条目参数键忽略；`size` 不适用（HappyWan 用 `resolution` + `ratio`，无像素尺寸参数）。

### 进度 / 取消 / 超时 / 错误映射

- 进度：提交 `submitting`；轮询 `queued` → `generating`；成功 `downloading`（100%，同样按阶段去重）；
  200 但缺 `task_status` 且无错误信息时为 `checking`（下次轮询重试）。同任务同阶段只上报一次
  （跨 5s 轮询去重）。
- 取消：入口先检查 `ctx.signal`，已中止立即抛「调用已取消」。
  - `videoStatus` 在途可被取消（与信号竞速，abort 立即返回「调用已取消」，不再返回旧状态）。
  - `submitVideo` 提交请求已发出后不中断，会等响应拿到 `taskId`；若期间被取消，会尽力调一次
    `cancel`（仅 PENDING 生效）后按「调用已取消」返回。
  - `cancelVideo` 入口与请求在途同样响应取消。
  - **宿主侧**：`generate_video` 工具超时（10 分钟）或用户取消时只停止轮询 / 下载，**不会**
    自动调用 `cancelVideo`，百炼侧任务可能继续执行并计费；需要取消时请让插件调取消接口或到
    百炼控制台手动取消。
- 超时：单次网络请求 `timeoutMs: 30_000`；三个契约方法在清单声明 90s 调用超时
  （提交 / 查询 / 取消都是短请求）；`generate_video` 工具自身的轮询总时限是 10 分钟（core 侧）。
- 错误映射（按状态码分派，只有对应状态才按词细分）：
  - 401 → `PROVIDER_AUTH_FAILED`；其余 4xx 仅当明确 Key 无效（`InvalidApiKey` / `Unauthorized`
    等）才归鉴权失败。
  - 402 → `PROVIDER_QUOTA`；403 命中配额词（`quota` / `arrear*` / `欠费` / `余额不足` /
    `额度不足` / `insufficient credit` / `free tier`）→ `PROVIDER_QUOTA`，否则 → `PROVIDER_UNAVAILABLE`
    （附「业务空间 ID、地域与 API Key 须匹配」指引）。
  - 429 → 命中配额词且不是限流词时为 `PROVIDER_QUOTA`，否则 `PROVIDER_RATE_LIMITED`。
  - 其余 4xx（如 400 InvalidParameter，包括 `exceeds 45 seconds` 这类长度限制）与 5xx →
    `PROVIDER_UNAVAILABLE`（model 相关词附可用模型）。
  - 空响应处理：200 但缺 `task_status` 且带错误 `code` / `message` → 失败并给出原因；完全空响应
    不判终态，按 `running` 继续轮询重试。
- 凭据边界：API Key 走实例敏感字段（`sensitive: true`），调用时经
  `ctx.credentials` 注入；不落盘、不入日志、不出错误消息。

## 布局

```
plugin.json      清单：runtime（entry / hostApi / network.allow['*.maas.aliyuncs.com'] /
                 timeouts / instanceFields[apiKey, workspaceId, region]）
                 + instances ['capability-model'] + 两条 video 条目（happywan / happywan-prime）
package.json     仅声明 "type": "module"（Node 据此把 dist/main.js 按 ESM 加载）
src/main.ts      插件源码（definePlugin + runPluginRuntime + host.net.fetch）
test/            端到端测试（fork 真实 dist/main.js，mock host-api 的 net.fetch）
build.mjs        esbuild 单文件 ESM 打包（复用 apps/desktop 的 esbuild）
icon.svg         插件图标
.kepcup-ignore   打包排除 build.mjs / src / test / tsconfig.json（发布包只带运行时产物）
```

## 构建、测试与校验

```bash
node plugins/dashscope-video/build.mjs
node node_modules/typescript/bin/tsc -p plugins/dashscope-video/tsconfig.json
node --test plugins/dashscope-video/test/dashscope-video.test.mjs
node packages/app-validator/dist/cli.js validate plugins/dashscope-video
node scripts/scan-plugin-runtime.mjs --dir plugins/dashscope-video
node packages/app-validator/dist/cli.js pack plugins/dashscope-video \
  --out /tmp/dashscope-video.kepcup
```

- `dist/` 不入库（根 `.gitignore` 的 `dist/` 规则）；测试与打包前先跑 `build.mjs`。
- 静态扫描（市场 CI 钩子）对执行型包 fail 即不出包；本插件预期 `PASS`
  （与 dashscope-t2i 同为 zod 字典包内出现 `chromewebstore.google.com` 的既有 WARN，不阻断）。

## 配置（多账号）

1. 扩展中心 → 已安装 → HappyWan 视频生成 →「管理」添加账号实例：
   - **百炼 API Key**（必填，敏感）：百炼控制台创建的 API Key。
   - **业务空间 ID**（必填）：即文档 `{WorkspaceId}`（控制台业务空间详情里查看），只填
     ID 本身（如 `llm-xxxx`），不要带 `https://` 或域名后缀。
   - **地域**（选填，默认 `cn-beijing`）：`cn-beijing` / `ap-southeast-1` /
     `ap-northeast-1` / `eu-central-1` / `us-east-1` / `cn-hongkong`。
   - 三者必须属于同一地域；网络白名单 `*.maas.aliyuncs.com` 由宿主强制。
2. Bot 详情 → 展开本插件卡片 → 勾选「HappyWan 视频生成（标准版）」或「HappyWan 视频生成（优速版 Prime）」条目。
3. 让 Bot 调 `generate_video`（例如「生成一段 5 秒的猫在屋顶奔跑的视频」）。

条目默认值（`plugin.json` 的 `capabilityModels[].params`）：`720P / adaptive / 5 秒 /
有声 / 无水印 / mp4 / auto`。选 720P + 5 秒而非官方默认 1080P + 智能时长（-1）是出于
成本与 10 分钟工具轮询窗口的考虑。**条目 `params` 目前在扩展中心界面里没有编辑入口，也不经
`generate_video` 透传给插件**：要调其它档位（如 `resolution: "1080P"`、`duration: 10`）需修改
本仓库 `plugin.json` 的 `capabilityModels[].params` 后重新打包安装，或等宿主 `generate_video`
透传这些参数。

## 已知限制

- **`generate_video` 工具目前只传 `prompt`（可选 `model`）**：分辨率 / 画幅 / 时长 /
  音频等只能用 `plugin.json` 里条目 `params` 的默认值（界面不可编辑）；图生视频、参考生视频、
  视频编辑与延长需要改清单里的 `params.media`（`[{type,url}]`）与 `reference_task_type`。
  等宿主工具扩参后可经 wire params 的 `images`（1 张首帧 / 2 张首尾帧）/ `resolution` /
  `ratio` / `duration` 传入。
- **智能时长（`duration: -1`）暂不可经 wire 传入**：宿主 `packages/shared/src/media/schema.ts`
  的 wire schema 对 `duration` 设了 `min(0)`，`-1` 会被拒；只能通过清单 `params.duration: -1`
  给默认值（如需）。属宿主侧约束，本插件未改。
- **多账号实例**：插件本身按 `instanceId` 隔离各实例的 `workspaceId / region / apiKey`（多实例
  隔离有测试覆盖）；但 capability-model 条目的宿主解析规则是「条目显式 `instance` 或插件唯一
  实例」，而条目没有 `instance` 字段 / 界面入口，添加并同时启用第二个实例后调用会报
  `INSTANCE_AMBIGUOUS`（与 dashscope-t2i 相同）。当前若要按 Bot 使用不同账号，需要宿主支持
  「Bot 级条目→实例绑定」；否则先只保留一个实例。
- **非敏感字段生效时机**：`workspaceId / region` 是非敏感实例字段，只在插件进程握手
  （`init.instances`）时下发；修改后需重启 KepCup 应用（或在扩展中心停用本插件后再启用）或
  等待空闲回收（5 分钟）才生效。API Key 是敏感字段，每次调用注入，改完即时生效。
- **宿主超时 / 取消不会取消上游任务**：`generate_video` 超时（10 分钟）或用户取消时只停止
  轮询，不会调用 `cancelVideo`，百炼侧任务可能继续生成并计费（见「取消」一节）。
- **重复轮询 / 空响应**：工具轮询期间宿主每 5s 查询一次；插件会去重进度上报，重复调用不会
  重复上报同一阶段。
- `generate_video` 工具总等待上限 10 分钟（core `VIDEO_TIMEOUT_MS`）：长时长高分辨率
  任务（如 45 秒 1080P / 4K）可能超时；任务仍在百炼侧继续，视频 URL 24 小时内有效。
- 宿主媒体契约 `prompt` 上限 20,000 字符（官方上限 25,000）。
- 官方文档默认分辨率 1080P、默认时长 -1；本插件条目默认 720P / 5 秒（见上）。
- `return_last_frame=true` 时百炼会返回 `last_frame_url`，但宿主 `VideoTaskStatus`
  只有 `videoUrl`，尾帧不会随工具结果返回（已知丢弃，如需尾帧请用 `return_last_frame: false`
  或等宿主扩展契约）。
- 任务查询 / 视频 URL 有效期 24 小时；超期查询返回 `UNKNOWN`（插件映射为失败并提示）。
