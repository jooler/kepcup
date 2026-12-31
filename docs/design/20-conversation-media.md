# 20 对话附件与媒体

用户在对话里上传文件、模型生成图片/语音/视频，是 Bot 从"纯文字聊天"走向"干活"的基本盘。本文覆盖三件事：**用户上传附件**（输入、队列、发送）、**媒体内联展示**（图片缩略图、音视频播放、灯箱放大预览）、**模型生成媒体**（图片已有，补语音与视频工具）以及**图片进模型视觉通道**。文件到达后"用哪个技能识别"的路由见 [22-file-skill-routing.md](22-file-skill-routing.md)；联网检索见 [21-web-search.md](21-web-search.md)。

## 决策

- **D61 附件与媒体**：用户附件走既有 `attachments` 通道（上传即落盘会话附件目录，草稿阶段预挂、flush 转正）；`drafts.add` 增 `attachmentIds`，发送前可移除（`attachments.detach`，仅限草稿阶段）；消息附件在渲染层按 mime 内联渲染——图片缩略图（懒加载 blob URL + 渲染层缓存）、视频挂载即加载并默认展示 ArtPlayer 播放器（暂停态、点击播放；不放右上角放大按钮）、音频点击加载后内联播放、其余保持文件 chip；点击图片 / 音频放大按钮打开灯箱（滚轮缩放、拖拽平移、双击适配、前后切换、下载）；新增 `generate_speech` / `generate_video` 工具（产物同 `generate_image`：执行型插件条目默认落 `plugin-data/{ns}/{name}/artifacts/`（DEV-131），数据型条目 / 全局槽位落 workspace `.generated/`；`output_dir` 可显式指定 workspace / 工作目录内的目录。落盘后由工具立即作为消息附件随消息发出——确定性投递，不依赖模型调 `send_message`；视频为提交+轮询的异步任务，工具内轮询并经 progress 汇报）；触发批中的图片附件在模型支持图像输入时以 image part 进入首条 user 消息（≤4 张、单张 ≤5MB），不支持时保持文本行并提示改用 `get_attachment`；上下文附件行补充 mime（见 20）。
- **D94 系统分享（macOS Share Extension）**：分享进来的文件同样落既有 `attachments` 通道（`conversations/{id}/attachments/`），不新增附件表字段；与普通上传不同的是，**这类消息的上下文附件行追加 workspace 副本 path**（`path="…"`，按查看 Bot 物化到 `<workspace>/.attachments/`，见 [44-macos-share-extension.md](44-macos-share-extension.md) §5.7）。普通上传附件 P0 保持原格式（只有 id / 文件名 / mime / 大小）。

## 1 现状与缺口

- 附件存储/RPC 早已备好：`attachments.upload`（base64 ≤40MB，core 侧 30MB 校验）、`attachments.get`、`{home}/conversations/{id}/attachments/`、草稿预挂（`draftId`）与 flush 转正（`attachToMessage`）——但渲染层没有任何上传入口，`drafts.add` 也没有附件参数，整条链路无人使用。
- `MessageAttachments.svelte` 只有「图标 + 文件名」chip；组件注释预留了 inline 预览扩展点。无灯箱。
- Bot 发附件的通道已通：`send_message.attachment_paths`（读 workspace 文件 → upload → attach）；
- **跨员工 / 任务追加附件（2026-12-31）**：跨员工工具（`relay_to_bot` / `delegate_to_bot` / `message_bot`）的 `source_message_ids` 把源消息全文与附件**复制**到目标对话（新附件 id，源附件在目标对话不可读；单次总大小 ≤100MB、单文件 ≤30MB，跨实例目标含附件拒绝）；`inject_task` / `send_to_task` 的 `attachment_paths` 把本地文件上传到当前对话再 claim 到注入 / `peer_message` 条目（≤8，图片进视觉通道）；委派行的复制附件 id 落 `delegations.attachments_json`（main 0103）。生成类工具的产物落盘（执行型插件条目 → 插件私有目录 `artifacts/`（DEV-131），数据型条目 / 全局槽位 → `.generated/`；任务可用 `output_dir` 显式指定 workspace / 工作目录内的目录）后由工具自身经同一组原语立即发出（`GeneratedMediaDelivery`），`send_message` 仍是模型主动发任意 workspace 文件的通道。
- 上下文里附件只是一行文本 `（附件：att_x 文件名 12KB）`；用户上传的图片**不会**进入模型——引擎唯一的 image 通道是 `ToolResult.images`（browser_screenshot），且不持久化。
- 模型侧 `MediaService` 已有语音 / 图像 / 视频的调用面（16 文档）；**DEV-133（2026-11-17）现状**：图像 / 视频生成的应用内实现（内置引擎方法、`capabilityModels.image/video` 全局槽位、`media.generateImage / generateVideo / videoStatus` RPC）已删除，由能力模型插件条目提供（唯一通道）；ASR / TTS 保留全局槽位——语音输入 / 语音回复（`media.transcribeSpeech` / `media.synthesizeSpeech`，26 号）是无 Bot 上下文的前台功能，插件条目（Bot 绑定域）无法接管。

## 2 用户上传链路

```
Composer（按钮/粘贴/拖拽）
  → attachments.upload（字节即传，渲染层预检 30MB；失败 chip 标错可重试）
  → 输入框下方 chip 展示（可 detach 移除）
  → messages.send({ text, attachmentIds })  ← core 校验归属后同事务挂到消息
```

- **空文本 + 附件**允许发送：`messages.send` 的 `text` 可为空字符串（渲染层保证「有文本或有附件」才发送）；消息气泡对空文本只渲染附件。
- **移除**：`attachments.detach {id}` 仅当附件尚未随消息发出（`message_id IS NULL`）可用，删除行与文件。
- **草稿 chip 的存在性校验**：未绑定附件 7 天后被 core 回收（`sweepOrphans`），而草稿快照里的 chip 会跨重启保留。`attachments.status {conversationId, ids}` 批量返回 `pending / sent / missing`（一次往返，不读字节）：进入会话水合草稿时对**所有**附件（含 pdf/docx）校验，`missing` 的摘掉并提示、`sent`（已被某条消息占用）的静默摘掉；发送被 `INVALID_INPUT` 拒绝且带附件时同样用它判因——`missing` 提示“附件已过期/不存在”，`sent` 提示“很可能上一次发送已受理、只是响应丢了，请先看会话”，两者都摘 chip 并回填文本，避免 chip 卡死、每次发送都报莫名错误。
- **发送按会话隔离**：`chat.send(conversationId, …)` 只发往发起发送时的会话（等待上传最长 60 秒，期间可切会话）；防重入闸按会话分闸，A 会话等上传时 B 会话可正常发送。
- 粘贴（`clipboardData.files`）与拖拽（`drop` 的 `DataTransfer.files`）复用同一条上传函数；大小超限/类型拒绝即时 toast（i18n）。

## 3 媒体内联与灯箱

- **渲染层字节获取**：`attachments.get` → base64 → Blob → objectURL；模块级 LRU 缓存（按附件 id，容量上限防内存膨胀），消息流复用同一缓存。
- **按 kind 分支**（`MessageAttachments` 内）：
  - `image/*`：缩略图（max-h 约 40 视高、圆角随连排规则），`<img>` onerror 回退文件 chip（HEIC 等不可解码格式自然降级）；
  - `video/*`：挂载即自动加载字节（`attachments.get` → 共享缓存）并默认直接展示 ArtPlayer 播放器（`ArtVideoPlayer`，默认暂停态显示首帧 / 控件，点击即播放；不再先显示「文件名 · 大小」占位卡等用户再点一次）；容器宽度 = min(原始宽度, 消息容器宽度)、高度按原始宽高比等比计算（`art-video-size.ts`）；控制条保留播放/暂停、进度、时间、音量与直达倍速按钮（默认 1x 判定按实际速率值比较而非格式化文本；默认 1x 档按钮只显示速表图标（内联 SVG，`currentColor` 跟随控制条前景色，渲染尺寸 24px）、不显示 `1x` 文字，非 1x 显示当前倍速文字，按钮内容宽度固定 34px 避免切换抖动，`aria-label` / `title` 始终包含当前倍速；支持键盘聚焦并用 Enter / Space 开合；点击直接弹出常用档位 0.5 / 0.75 / 1 / 1.25 / 1.5 / 2 列表（条目始终是文字倍速，`1x` 仍显示为 `1x`）并高亮当前档位，打开时聚焦当前档位、方向键 / Home / End 在档位间移动、Enter / Space 选中，点选即生效并关闭；选中档位、Esc、指针移出播放器或再次点击按钮关闭时焦点回到按钮，点外部、Tab 或销毁关闭时不抢焦点（Tab 不拦截默认导航，待浏览器完成焦点移动后再收起菜单），Esc 只关弹层不退出窗口全屏；不启用 ArtPlayer 自带设置面板与倍速二级菜单，默认 1x），全屏只保留 ArtPlayer 自带的窗口全屏（`fullscreenWeb`，fixed 铺满窗口，Esc 退出并接入全局 Esc 层级；控制条窗口全屏按钮两态图标均为自定义内联 SVG，`fill=currentColor` 跟随控制条前景色：未全屏的进入态为向外展开的对角箭头，渲染尺寸 15.3px（速表按 1024 viewBox 内容占比取 24px；全屏进入态初版 18px 后按用户目测反馈再缩小为 0.85 倍即 15.3px）；全屏后的退出态为向内收缩的四角箭头，按内容占比（约 82.9%）反推取 18.1px，使两态视觉尺寸一致、切换不跳动），移除画中画与浏览器原生全屏（同时关闭双击触发原生全屏）；右上角不放放大按钮；字节解析失败回退文件 chip；
  - `audio/*`：占位卡（文件名/大小）→ 点击后加载字节内联 `AudioPlayer`，可再点放大按钮进灯箱；
  - 其余：文件 chip 不变（点击下载）。
- **灯箱**：全局单例组件挂 `ChatView`（渲染时 portal 到 body 末尾并自带 `app-no-drag`——app-region 矩形沿 DOM 顺序收集、z-index 不参与，原地渲染会被 ChatView 顶部 h-16 drag 条与右栏头部 drag 矩形盖住，顶栏按钮点不动，见 app.css），输入为「当前消息的媒体附件列表 + 起始下标」；Dialog 容器 + 自绘缩放（滚轮以光标为中心、指针拖拽平移、双击 1x↔适配、Esc 关闭、←/→ 前后切换）、工具条（缩放比例、下载、关闭）。下载用 blob URL + `<a download>`，不需要主进程参与。
- 用户上传与模型生成的媒体走同一渲染路径，不区分来源。

## 4 模型生成媒体

| 工具 | 能力 | 行为 | 默认落点 / `output_dir` |
|---|---|---|---|
| `generate_image` | image | 同步生成，返回路径 | 执行型插件条目 → 插件 `plugin-data/{ns}/{name}/artifacts/`；数据型条目 → `<workspace>/.generated/`；`output_dir?` 可显式指定（付费前预检） |
| `generate_speech` | tts | 文本 → 语音（voice/format/speed 可选），`{name}.mp3` 等 | 同上（插件 `artifacts/` / `.generated/`）；`output_dir?` |
| `generate_video` | video | 提交任务 → 工具内轮询（约 5s 间隔），ctx.progress 汇报阶段，总时限 10 分钟；产物下载挂取消信号与 2 分钟独立超时（content-length 预检 + 200MB 上限），`{name}.mp4` | 提交前预检 `output_dir?`；未指定时同上（插件 `artifacts/` / `.generated/`） |

- **能力来源（DEV-133）**：image / video 由能力模型插件条目提供（无全局槽位，未绑定条目即插件导向的 `CAPABILITY_NOT_CONFIGURED`）；tts / asr 保持「Bot 绑定条目 > 全局槽位 > 未配置」（语音输入 / 语音回复是前台功能，见 16 / 26 号）。
- 未配置 / 未绑定条目时一致返回 `SETUP_REQUIRED`（facade 捕获 `CAPABILITY_NOT_CONFIGURED / PROVIDER_AUTH_FAILED` 记 requirement：speech → `tts`、image → `image`、video → `video`），复用 D58 内联设置引导——tts / asr 走 `CapabilityModelSection` 设置卡；image / video 的条目缺凭据走插件实例凭据卡（D124），完全未绑定条目时渲染层给出「安装能力模型插件」的引导卡（打开扩展中心）。
- 产物由工具落盘后立即作为消息附件发出（`GeneratedMediaDelivery`，任务内为进度消息）；`send_message.attachment_paths` 保留为模型主动发文件的通道。消息到达后即走第 3 节渲染。插件数据目录对网关不可读，投递用 `hostOwned` 模式显式放行该根（DEV-131）。

## 4.1 语音能力的标准接口（DEV-133）

ASR / TTS 保留全局槽位的同时，把「标准接口」做进 OpenAI 兼容通用适配器（自定义供应商实例也能承载语音槽位）：

- **TTS**：`POST {baseUrl}/audio/speech`（OpenAI 请求体 `{model, input, voice?, response_format, speed?}`；`SpeechParams.format` 的 mp3 / wav / opus 直接映射 `response_format`，voice 缺省 `alloy`；响应为二进制音频 → base64）。
- **ASR**：`POST {baseUrl}/audio/transcriptions`（OpenAI multipart：`file`（按 audioMime 构造 Blob、文件名带正确扩展名）+ `model` (+ `language`)，响应 `{text}`；错误归一与 `media/http.ts` 同族语义，不改其既有实现）。

DashScope 的语音路径**保留不变**：TTS 三路分流（qwen-audio-tts / qwen3-tts / cosyvoice 原生端点）与 ASR 兼容根 `input_audio`——这是厂商原生形态优于通用标准接口的先例，仅对没有原生适配的供应商走 OpenAI 兼容标准端点。

## 5 图片进视觉通道

- `EngineMessage` 增可选 `images: [{mimeType, base64}]`；orchestrator 组装触发消息时从**触发批**消息的图片附件取字节（≤4 张、单张 ≤5MB，超限跳过并保留文本行）。
- 引擎在建首条 user 消息时判定 `model.input` 含 `image`：支持 → text + image blocks；不支持 → 丢弃字节、追加一行提示（「图片未注入：当前模型不支持图像输入，可用 get_attachment 或配置多模态模型」）。判定逻辑与 `ToolResult.images` 同源。空文本（纯附件）不产生空 text block——部分厂商（Anthropic）对空文本块直接 400。
- `run_steps` 的 `request` 记录对 image block 脱敏为占位（`[image image/png ~120KB]`），避免 base64 灌库——模型「看到什么」仍完整（有占位即看到了图）。完整请求 JSON 本身也落本地文件（`{home}/media/run-steps/requests/`），DB 行只存 `localPayload.path` 相对地址；启动迁移会把历史内嵌图片抽成 `{home}/media/run-steps/<sha256>.<ext>`（同一张图只存一份）并把旧版内嵌海报移到 `{home}/media/widget-posters/`。
- 历史消息中的图片不回放（仅触发批注入一次）；需要回看的路径是 `get_attachment`（复制到 workspace 后 `read` 工具同样产 image part）。

## 6 测试锚点

- core 单测：drafts 附件绑定/校验/detach/级联清理；flush 转正后 `message.attachments` 完整；`generate_speech/generate_video` 工具（假媒体 facade：成功、能力缺失 SETUP_REQUIRED、视频轮询超时）；视觉注入（EngineMessage blocks 组装、超限跳过、不支持模型的文本替换、persistSteps 脱敏）。
- e2e：上传图片发送 → 缩略图渲染 → 灯箱打开；mock-llm 场景下 bot 带图回复的展示。

## 7 非目标

- 不做附件续传/分片（30MB 内一次传完）、不做消息编辑改附件、不做 HEIC 转码（降级为 chip）、不做视频转码与缩略帧提取、不把历史图片回放进上下文。语音输入（按录转文字 / 语音消息）后续另行落地，见 [26](26-voice-input.md)。
