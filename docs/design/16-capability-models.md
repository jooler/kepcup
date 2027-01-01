# 16 能力模型（非对话模型）与厂商适配

> **D155（2026-12-14）**：`decision` 能力模型（命令安全判断）与 `systemone` 决策协议是**可选后续**；P0 的误杀修复不依赖它。它不属于媒体能力，运行时由 core 决策服务消费，`media` 网关显式排除。设计见 [68-command-guard-and-decision-model.md](68-command-guard-and-decision-model.md)。

对话（推理）模型走 pi 的厂商注册表（见 [14-models-and-browser.md](14-models-and-browser.md)），本篇定义其余模型能力——向量、重排、多模态（图片理解）、语音识别、语音生成、实时语音——的**配置方式**与**逐厂商 API 适配**。

**中间层结论（2026-12-31）**：各家 TTS / ASR / 实时语音的数据结构与端点标准并不统一（同为百炼，qwen-audio-4-tts / qwen3-tts / qwen-audio-3.x 音频生成系 / cosyvoice 四种协议；ASR 有兼容 chat 与原生 multimodal-generation 两条通道；实时语音是独立 WebSocket 事件协议）。仓库现有 `MediaService`（应用内唯一调用入口，按能力槽位解析实例与凭据）+ `VendorAdapter`（逐厂商实现、把各家请求 / 响应 / 事件格式化为应用内部标准类型）就是这层中间层；本期把 dashscope 适配器内的「模型 id 硬编码分流」收敛为每能力一张**协议路由表**（`resolveTtsRoute` / `resolveAsrRoute`），新增型号只改路由表或加一条分支，调用方（工具 / RPC）仍只面对厂商无关参数。联网检索供应商（web_search 工具的配置）见 [21-web-search.md](21-web-search.md)；语音/视频的 Bot 工具消费见 [20-conversation-media.md](20-conversation-media.md)。

**DEV-133（2026-11-17）**：图片生成与视频生成的应用内实现（内置厂商引擎方法 + `settings.capabilityModels.image/video` 全局槽位 + `media.generateImage / generateVideo / videoStatus` RPC）已**全部删除**——这两类能力统一由能力模型插件条目提供（唯一通道），见文末「插件条目」与 [60 号](60-capability-model-plugins.md) / [61 号](61-plugin-runtime-platform.md)。`ModelCapability` 枚举保留 `image / video`（插件清单条目仍以这两种能力声明）。ASR / TTS 保留全局槽位：语音输入 / 语音回复（`media.transcribeSpeech` / `media.synthesizeSpeech`）是**无 Bot 上下文的前台功能**，插件条目是 Bot 绑定域、无法接管。

## 设计原则

旧方案按厂商组织：一个厂商条目里按能力登记若干模型，再为每能力另设「默认引用」，用户面对两层间接（条目 + 默认引用），且厂商弹框里要一次看懂六种能力的端点差异。新方案按**用户心智**组织：

> 需要什么类型的模型 → 用哪个厂家的 → 提供需要的配置。

- 每种能力在设置页占一个独立 section，配置 = **厂商 + 模型 + Key**；一种能力至多一条生效配置。
- 厂商下拉只列出**已适配该能力**的厂商（由描述符的能力矩阵决定）；某厂商缺某能力时天然不出现。
- 端点差异完全下沉到适配层：用户永远只填一个兼容根（厂商条目，可选）、模型 id 与 Key，不需要按模型类型填多个 URL。
- API Key 按**厂商**共享：同一厂商的对话与各能力配置复用同一条 Key（`provider:{厂商id}`），在任意 section 设置后全局生效。

内置厂商与能力矩阵（2026-10 对照官方文档核验）：

| 能力 | 阿里云百炼 | 火山方舟 |
|---|---|---|
| chat | ✓ | ✓（seed-2.1 系、deepseek-v4 系） |
| embedding | ✓（文本 + 多模态向量） | ✓（仅多模态向量端点，见下文） |
| rerank | ✓（原生 text-rerank） | ✗（数据面无 rerank 接口，重排在 VikingDB） |
| multimodal | ✓ | ✓（seed-2.1 系自带多模态理解） |
| asr / tts | ✓ | ✗（语音属火山独立语音产品线） |
| realtime（实时语音） | ✓（qwen-audio-4-live，WebSocket /api-ws/v1/live，需业务空间专属域名——在供应商实例填 `workspaceId` 自动推导） | ✗ |
| image / video | ✗（DEV-133：交由能力模型插件条目，dashscope-t2i 插件为图片试点） | ✗（同左；seedream / seedance 不再走内置引擎） |

预置模型只登记核验时官方「模型列表」**在售**的 id（下线模型实测/文档均不可用，如方舟 seed-1.6 系、doubao 文本向量）；DEV-133 起 qwen-image / wan 系与 seedream / seedance 系不再出现在内置预置里（图像 / 视频生成由插件条目承载）；datalist 仅供候选，可自由输入其他 id。

## 设置页结构（设置 - 模型）

v0.5.6 起为两栏布局（对齐 ZCode 的模型设置）：左栏顶部「**模型配置**」条目收纳全部非供应商配置，其下是**供应商实例**列表（分组渲染管线保留、分组编辑暂不开放），右栏为选中条目的详情；同一厂商可重复添加（各自 baseUrl / Key / 模型），模型在实例内声明能力。

| 位置 | 内容 |
|---|---|
| 模型配置 | 默认模型（主/轻量 + 组件审查模型）、并发上限、**能力槽位**（向量 → 重排 → 图片识别 → 语音识别 → 语音生成 → 实时语音 → 决策；DEV-133 起图片 / 视频槽位已删，这两个能力由插件条目承载、入口在扩展中心，每个槽位一条「供应商实例 + 模型」默认选择，候选由模型的**输入 / 输出两区声明**经共用谓词筛选 + 厂商预置 id；**图片识别**（`multimodal`）= 输入含 `image` ∧ 输出含 `text`，**决策**（`decision`）= 输出含 `decision`，决策模型即使用户勾了输入图片也不会进图片识别候选）、向量来源（本地模型 / 上方向量槽位） |
| 供应商实例详情 | 连接区（baseUrl / Key / 测试连接 / 启停 / 删除；阿里云百炼实例另有「业务空间 ID（workspaceId）」与「业务空间地域（cn-beijing / ap-southeast-1 / us-east-1）」两个厂商特殊字段，填了即自动推导业务空间专属根并显示当前生效地址）+ 模型列表（模型 ID、上下文、派生能力 badge、编辑弹框：左右两区勾选输入（文本 / 图片 / 视频 / 音频）与输出（文本 / 图片 / 视频 / 音频 / 实时语音 / 向量 / 排序 / 决策）+ 上下文窗口；视频 / 音频输入当前只作元数据；决策 / 实时语音输出与其他输出互斥） |
| 添加供应商 | **替换右栏容器**（非弹框）：扁平模板网格（不分组），我们的 dashscope / volcengine 两张媒体厂商卡 + ZCode 内置目录 32 张模板卡（同供应商不同端点是独立卡片，OpenAI 兼容根 / Anthropic 端点 / 预置模型 / 图标取自 ZCode 核验数据）+ pi-ai 内置供应商目录 13 家（`builtinCatalog` 实例——模型清单直接来自 pi，注册表不覆盖同名 provider）+ TypeSafe / OpenCode Zen / OpenCode Go 三张决策模型模板，共 50 张 + 创建自定义供应商卡（pi 内置目录模板只能添加一次；实例内模型 id 必须唯一，模板 presets 与 decisionPresets 同 id 时以决策为准）。对话线协议按实例 `api` 字段路由（openai-completions / anthropic-messages / openai-responses，pi 三种都有实现）。 |

模板与媒体能力的边界：dashscope / volcengine 模板带 `vendor`（向量/重排/语音等走原生适配器）；anthropic-messages 端点实例与 pi 目录实例不提供向量 / 重排 / 语音等 OpenAI 兼容媒体能力（能力槽位候选排除）；其余模板与自定义实例为 对话 + 向量 + 标准语音（DEV-133：通用适配器补齐 OpenAI 兼容 `/audio/speech` 与 `/audio/transcriptions`）。唯一例外是**图片识别（multimodal）**：用户已添加的任意供应商实例（含自定义、anthropic-messages / openai-responses 模板与 pi 内置目录实例）只要模型具备图片识别能力就进入候选，运行时经 pi 模型注册表按实例线协议调用（见下文「多模态」）。

### 向量来源的本地实现（DEV-007 已落实）

`source='local'` 时的推理栈完全经环境管理器按需安装到应用私有目录，**不入应用安装包**：

| 组件 | 环境条目 | 内容与体积 | 来源 |
|---|---|---|---|
| 模型 | `embedding-model` | `jina-embeddings-v2-base-zh` q8 量化 ONNX 导出（768 维 / 中英双语 / mean 池化），`model.onnx` + `vocab.json` + `merges.txt` + `config.json`，合计约 163MB | jinaai 官方权重（Apache-2.0）的 Xenova 移植，ModelScope 分发 |
| 运行库 | `onnxruntime` | `onnxruntime-node` + `onnxruntime-common` npm tarball，约 114MB | npm 官方 tarball（registry.npmmirror.com 与 registry.npmjs.org 字节一致，integrity 已核对） |

- **审批与安装**：两个条目合成**一张审批卡**（体积为合计，明细在原因里写全），批准后先装运行库再装模型（`EnvManager#ensureChainedItem`，模式同 uv→python）；安装完成自动触发一次 `memory_vec_rebuild`（旧条目此前只有全文检索）。catalog 用 `files` 安装类型逐文件钉住 url/sha256。
- **加载**：`LocalEmbedder` 用 `createRequire` 从 `toolchains/onnxruntime/{version}/` 加载 onnxruntime-node，会话与词表按安装目录做模块级缓存；embedder id 为 `local:jina-embeddings-v2-base-zh@{version}`，换模型/版本即换 id，向量索引自动重建。
- **GPU 加速按宿主自动选执行单元**（`env/gpu.ts`）：macOS CoreML（随包内置）、Windows DirectML（随包携带 `DirectML.dll`，任意 DX12 显卡：NVIDIA/AMD/Intel，无需 CUDA/cuDNN）、Linux CPU（npm 发行包未携带 CUDA EP——如需 Linux GPU 加速须改用 CUDA 发行包，记跨系统清单）。首选 EP 会话创建失败时回退纯 CPU，推理永不因此失败。
- **性能**（macOS arm64 实测，q8）：短句 warm 单条约 4ms（CPU EP）/ 约 26ms（CoreML EP，调度开销所致，仍满足 ≤50ms 预算）；会话创建约 170ms-2s（一次性，CoreML 编译较慢）；1024 token 单条约 367ms——序列截断 512 是主要吞吐护栏。
- **推理与分词**：JinaBERT（ALiBi，8192 上下文，产品截断 512）输出 `last_hidden_state`，`LocalEmbedder` 对全体位置做 mean 池化后单位归一（余弦即点积）；分词为 RoBERTa 字符级 BPE——自实现纯 TS（`memory/bpe-tokenizer.ts`：NFC + 小写、`\w+|[^\w\s]+` 预切分、按 merges rank 贪心合并、未收录符号 `<unk>`、`<s>…</s>` 包裹），与 HF tokenizers 逐 id 对齐，无新增 npm 依赖。

## 数据模型

**v0.5.6 供应商实例化**（本节为现行模型；文末记迁移）：

```ts
// shared/domain/model-io.ts
ModelInput  = 'text' | 'image' | 'video' | 'audio';
ModelOutput = 'text' | 'image' | 'video' | 'audio' | 'vector' | 'rerank' | 'decision';

// shared/domain/types.ts
providerModelSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(200).optional(),
  contextWindow: z.number().int().positive().max(10_000_000).default(128_000),
  input: z.array(modelInputSchema).min(1).default(['text']),   // 输入支持
  output: z.array(modelOutputSchema).min(1),                  // 输出支持（必填）
  decisionApi: z.string().min(1).max(64).optional(),          // 决策协议；缺省 auto
});

providerInstanceSchema = z.object({
  id: /^(custom:)?[a-z0-9][a-z0-9_-]{0,63}$/, // 注册表 id & 密钥名段
  vendor: vendorIdSchema.nullable().default(null), // null = 自定义 OpenAI 兼容端点
  name: z.string().min(1).max(100),
  baseUrl: z.string().url().optional(),
  workspaceId: dashscopeWorkspaceIdSchema.optional(), // 阿里云百炼业务空间 ID（仅 vendor='dashscope'；DNS 标签）
  region: dashscopeRegionSchema.optional(),          // 百炼业务空间地域：cn-beijing（默认）/ ap-southeast-1 / us-east-1
  enabled: z.boolean().default(true),
  group: z.string().max(50).optional(),          // 预留分组（UI 暂不开放）
  api: providerApiSchema.default('openai-completions'),
  decisionApi: z.string().max(64).optional(),    // 实例级决策协议默认（模板携带）
  builtinCatalog: z.boolean().default(false),
  models: z.array(providerModelSchema).default([]),
});

settingsSchema.modelProviders = z.array(providerInstanceSchema).default([]);

// shared/domain/vendors.ts —— 供应商实例的**生效** API 根（对话 / 决策 / 媒体 / 实时语音共用同一口径）
resolveProviderBaseUrl(instance): string | undefined;
// 1) vendor='dashscope' 且填了合法 workspaceId，baseUrl 缺省或仍是百炼公共根
//    （dashscope.aliyuncs.com / dashscope-intl.aliyuncs.com / dashscope-us.aliyuncs.com 及地域子域
//    （cn-beijing / cn-hongkong / ap-southeast-1 / us-east-1 等；排除 coding.dashscope.aliyuncs.com
//    等非地域专有端点）、裸地域 maas 根（cn-beijing / ap-southeast-1 / us-east-1 .maas.aliyuncs.com））
//    → `https://{workspaceId}.{region}.maas.aliyuncs.com/compatible-mode/v1`
//    （用户不必再手填 API 根；实时语音等通道只在业务空间专属域名上提供；region 运行时非法值
//    兜底回退 cn-beijing）
// 2) 其它 → 实例 baseUrl 原样生效（手填的自定义 / 已写好的业务空间专属地址优先，不被 workspaceId 覆盖）

capabilityModelSchema = z.object({
  provider: z.string().min(1).max(80),           // 供应商实例 id
  model: z.string().min(1).max(200),
});
settingsSchema.capabilityModels = { embedding, rerank, multimodal, asr, tts, realtime, decision }; // 7 个键；DEV-133：image / video 键已删（存量 JSON 残留键随 parse 静默剥离）
```

### 输入 / 输出两区模型（2026-12-31）

- **唯一事实源**：模型登记只写 `input`（`text / image / video / audio`）与 `output`（`text / image / video / audio / realtime / vector / rerank / decision`），不再写 `capabilities`；视频 / 音频输入当前仅元数据（运行时暂未接入）。
- **共用谓词**（`packages/shared/src/domain/model-io.ts`，core / 桌面端 / team-server 共用）：
  - 对话 `chat` = `input∋text ∧ output∋text`；图片识别 `multimodal` = `input∋image ∧ output∋text`；决策 `decision` = `output∋decision`；
  - 向量 `embedding` = `output∋vector`；重排 `rerank` = `output∋rerank`；语音识别 `asr` = `input∋audio ∧ output∋text`；语音合成 `tts` = `output∋audio`；
  - 实时语音 `realtime` = `output∋realtime`（实时语音模型单独声明 `output=['realtime']`，因此天然不落进 chat / tts / asr 候选）。
- **互斥与去重**：`output` 含 `decision` 或 `realtime` 时不得再含其它输出（两者都只能单独声明；历史混合数据按 `decision` 优先、其次 `realtime` 归一）；`input` / `output` 不允许重复枚举项；同一供应商实例内模型 id 必须唯一（`providerInstanceSchema` 拒绝重复）。决策模型勾了图片输入不会再被图片识别候选旁路。
- **派生兼容字段**：`ProviderInfo.models[].capabilities` 保留为 `deriveCapabilities(input, output)` 的只读视图；`vision` 仅在满足图片识别谓词（`input∋image ∧ output∋text`）时置 `true`——**模板预置模型建档时**即按 pi-ai 内置目录的视觉元数据把 `input` 落成 `['text', 'image']`（`templatePresetInputs`），运行时不再按模型 id 回填 pi 目录（用户显式取消图片输入后不再算视觉）。
- **旧数据迁移**（`migrateLegacyModel`，幂等；读路径执行；旧记录未声明 `input` 时 core 按 pi 目录为视觉对话模型补 `image`，显式写过 `input` 的保留原值）：`chat → text/text`（带旧 `input:['image']` 则 `text,image/text`）；`multimodal → text,image/text`；`embedding → 旧input??text / vector`；`rerank → text/rerank`；`asr → audio/text`；`tts → text/audio`；`realtime → text,audio/realtime`；`decision → 旧input??text / decision`（旧混合异常按决策优先）；`image/video → text/image|video`。
- **弹框允许集**（`allowedInputsForInstance` / `allowedOutputsForInstance`）：输入区所有实例放开四选项（video/audio 标注暂未接入）；输出区按适配器收口——pi 内置目录：文本 / 决策；百炼：文本 / 向量 / 重排 / 语音 / 实时语音 / 决策；火山方舟：文本 / 向量 / 决策；Anthropic 端点：文本 / 决策；其余自定义兼容端点：文本 / 向量 / 语音 / 决策。
- **设置页面与镜像**：桌面端（`apps/desktop/src/renderer/src/lib/features/settings/model-capabilities.ts`、`provider-instances.ts`）与 team-server console（`console/src/lib/model-capabilities.ts`、`model-options.ts`）的弹框草稿、候选筛选、派生 badge 全部复用 shared `model-io.ts`（`matchesCapabilitySlot` / `deriveCapabilities` / `allowed*ForInstance` / `migrateLegacyModel`）；保存只写 `input` / `output`，供应商表单重存时按 id 保留既有对话模型的两区声明（`mergeVendorChatModels`，不冲掉已编辑的输入 / 输出）。
- **传给 pi 的输入过滤**：pi 只接受 `text | image`，注册 / 分类时过滤 `video | audio`。
- **兼容不变式**：内置厂商首个实例沿用厂商 id（`dashscope`），重复添加追加 `-2`/`-3`；自定义实例带 `custom:` 前缀。存量模型 ref（`defaultMainModel` 等 `provider/modelId`）与密钥名（`provider:{实例id}`）在迁移后全部原样有效。
- 同一厂商可建多个实例（各自 baseUrl / Key），用于为不同能力的模型接不同端点；能力槽位与对话注册表都按实例 id 路由。
- 对话注册表只收录 `isChatModel(input, output)` 的模型；其余能力由 media 网关按 `capabilityModels.{cap}.provider` 找实例路由适配器（内置厂商 → 原生适配器；`vendor=null` → OpenAI 兼容通用适配器，仅 `embed` 有跨厂商事实标准）；决策模型走 `packages/core/src/decision/` 的协议注册表。
- 内置厂商能力矩阵（`VENDOR_DESCRIPTORS`）带 `inputs` / `outputs` 允许集与各槽位 `presets`；自定义实例为 对话 + 向量 + 标准语音（TTS / ASR）。pi 内置厂商（openai 等）不进此列表，仍在模型下拉中按 Key 出现。
- **迁移**（`migrateLegacyModelProviders`，core 读路径执行并写回）：旧 `customProviders` / `vendorProviders` / `capabilityModels.{vendor,…}` 一次性搬进实例列表；能力引用改写为 `{provider, model}`，引用厂商无条目时补建空实例（能力模型可单独配置）；模型旧 `capabilities` 一并经 `migrateLegacyModel` 迁移为两区声明。schema 不再包含 legacy 字段。

`embedding.source`（`'' | 'local' | 'provider'`）与 `embedding.dim` 保留；`source='provider'` 即「使用向量槽位的配置」。

## 适配层契约

core 侧 `media/` 每家厂商一个适配器，实现厂商无关的 `VendorAdapter`（`types.ts`）。网关（`service.ts`）按能力取 `capabilityModels[capability]`，解析出厂商、模型与 Key 后路由：

| 方法 | 能力 | 语义 |
|---|---|---|
| `embed(ctx, model, texts)` | embedding | 文本向量，返回与输入同序的 `number[][]` |
| `rerank?(ctx, model, params)` | rerank | `query + documents[] → [{index, score}]`（按 score 降序）+ 可选 `usage`（厂商上报的 token，记账用） |
| `understandImage?(ctx, model, params)` | multimodal | 图片理解（视觉问答），返回文本 |
| `transcribeSpeech?(ctx, model, params)` | asr | 语音转文本 |
| `synthesizeSpeech?(ctx, model, params)` | tts | 文本转语音（base64） |
| `openRealtime?(ctx, model, params)` | realtime | 实时语音：建立会话并返回标准化的 `RealtimeSession`（ready / sendAudio / sendText / events / close） |
| `generateImage?(ctx, model, params)` | image | 文生图 / 图片编辑（**仅执行型插件托管适配器实现**，DEV-133 内置厂商已移除） |
| `submitVideo / videoStatus / cancelVideo?` | video | 异步任务提交 / 轮询 / 尽力取消（同上，仅插件托管适配器） |

`VendorAdapter` 契约冻结（`ModelCapability` 含 image/video——插件清单仍声明这两种能力；安装期校验「条目声明的能力 ∈ 引擎 capabilities」，内置引擎不再声明 image/video，绑引擎的生成条目拒装 `PLUGIN_INVALID`）。未挂方法的组合在 UI（能力矩阵）与运行时（`NOT_IMPLEMENTED`）都不开放。网关公开方法：`rerank`、`understandImage`、`embedTexts(provider, model, texts)`、`embeddingReady()`、`openRealtimeSession(params)`（实时语音单点入口，返回标准化流式会话对象）、`testCapability(capability, {provider, model})`（`provider` = 供应商实例 id；`realtime` 探测 = 建连 → 等 `session.updated` → `session.close`）；RPC `media.synthesizeSpeech / transcribeSpeech / rerank / understandImage`（DEV-133：`media.generateImage / generateVideo / videoStatus` 已删——渲染层无生产调用方，Bot 工具走条目路径）。`media.*` 入参的 `model` 是**裸模型 id**（省略时用能力配置），不再携带厂商前缀。

## 逐能力 API 参考

以下端点均以厂商的 baseUrl / apiRoot 为基准（见各厂商描述符）。截至实现时的官方文档口径；厂商侧字段演进以官方文档为准，预置模型 id 仅供 datalist 候选，可自由输入。

### 向量（embedding）

| 厂商 | 端点 | 说明 |
|---|---|---|
| 百炼 | 兼容根 `POST /embeddings` | `text-embedding-v3/v4`、Qwen3-Embedding 系列（OpenAI 格式） |
| 百炼 | 原生 `POST {apiRoot}/api/v1/services/embeddings/text-embedding/text-embedding` | v1/v2 早期模型；`input.texts`，25 条/批 |
| 百炼 | 原生 `POST {apiRoot}/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding` | `tongyi-embedding-vision` / multimodal 系列；`input.contents[{text}]`，10 条/批 |
| 火山方舟 | `POST {baseUrl}/embeddings/multimodal` | 官方现役向量端点只剩多模态向量化 API（文本向量模型与 OpenAI 文本 `/embeddings` 已下线）；`input` 为带 type 的对象数组（文本项 `{type:'text', text}`），且**整个 input 融合为单个向量**——批量语义（一条文本一个向量）必须逐条请求，适配器并发发出后按输入顺序归位；响应 `data.embedding` |

适配器按模型家族路由（百炼：vision/multimodal → 多模态原生端点，`text-embedding-v[12]` → 早期原生端点，其余 → 兼容根）。网关保证调用方拿到与输入同序的向量。

预置：百炼 `text-embedding-v4 / text-embedding-v3 / tongyi-embedding-vision-plus-2026-03-06`；方舟 `doubao-embedding-vision-251215`（前代 250615 官方标注「即将下线」）。

### 重排（rerank）

统一契约：`{query, documents[], topN?}` → `results: [{index, score}]`（index 为输入文档下标，score 降序），可带 `usage: {inputTokens?, totalTokens?}`（厂商响应里的 `usage.total_tokens` / `input_tokens`，由 `media/rerank.ts` 解析后进用量账本）。检索场景一次候选 ≤ 20 条，远低于各家上限。

| 厂商 | 端点 | 请求体 | 响应 | 备注 |
|---|---|---|---|---|
| 百炼 | `POST {apiRoot}/api/v1/services/rerank/text-rerank/text-rerank` | `{model, input: {query, documents}, parameters: {top_n, return_documents: false}}` | `output.results[].{index, relevance_score}`、`usage.{total_tokens, input_tokens}` | 模型 `gte-rerank-v2`、`qwen3.7-text-rerank`；上限 500 条/请求；`qwen3-rerank` 走独立的兼容式 `/reranks` 端点，暂不适配。官方文档域名已切至 `{业务空间}.cn-beijing.maas.aliyuncs.com`——baseUrl 覆盖以 `/compatible-mode/v1` 结尾时 apiRoot 推导仍成立 |

火山方舟数据面**没有** rerank 接口与 rerank 模型（官方模型列表与 API 手册均无；重排能力在 VikingDB 向量库，属异构产品与鉴权体系），能力矩阵不开放；不要凭模型命名规律推测 rerank 型号。

预置：百炼 `gte-rerank-v2 / qwen3.7-text-rerank`。

### 多模态（multimodal，设置页「图片识别模型」）

设置页能力槽位称**图片识别模型**（`capability.multimodal`，底层键仍为 `multimodal`）。用途：对话模型不支持图片输入时作为识图兜底（`understand_image` 工具、任务注入坞与附件预检消费同一槽位）；也面向独立的图片理解调用（`media.understandImage`）。

候选口径（设置页与设置目录适配器一致）：候选来自用户**已添加的供应商实例**——模型满足两区谓词 `input∋image ∧ output∋text` 即具备图片识别能力（决策模型输出为 `decision`，即使勾了图片输入也不会进候选）；`input` 是唯一事实源（模板预置向量模型已在建档时按 pi 目录落 `image`，旧数据在读路径迁移时补，运行时不再按模型 id 回填；`ProviderInfo.models[].vision` 只是该谓词的派生展示）。

另加厂商预置 id（百炼 `qwen3-vl-plus / qwen-vl-plus`，方舟 `doubao-seed-2-1-pro/lite`）。模型 ID 下拉/选择默认列出以上全部模型，不再限于专门的 multimodal 模型；已存配置即使不在候选中也会保留显示。

调用路由：
- dashscope / volcengine 厂商实例：沿用各自 OpenAI 兼容根 `POST /chat/completions`，`messages[0].content = [{type: 'image_url', image_url: {url}}, {type: 'text', text}]`（`media/vision.ts`）；图片用 URL 或 data URI。
- 其他实例（自定义 / 模板 / pi 内置目录）：`completeVisionImage` 经 pi 模型注册表按实例的 `api`（openai-completions / anthropic-messages / openai-responses / pi 内置目录）发送带图请求；模板预置视觉模型的 `input` 已在建档时落上 `image`，视觉桥按两区声明转发。
- 响应文本取回复中的 text 段；未返回文本报 `PROVIDER_UNAVAILABLE`。

与对话链路的分工：Bot 对话中用户发图仍由 pi 注册表里 `input` 含 `image` 的对话模型处理；对话模型不支持视觉时由上述设置提供识图兜底（任务侧 `understand_image`；注入坞预检要求已配图片识别模型）。

### 语音识别（asr）

| 厂商 | 端点 | 说明 |
|---|---|---|
| 百炼（qwen3-asr 系列） | 兼容根 `POST /chat/completions` + `input_audio` 内容块 | `qwen3-asr-flash`；音频为 data URI，回复即转写文本；语种经 `asr_options.language` |
| 百炼（qwen-audio-asr 系列） | 原生 `POST {apiRoot}/api/v1/services/aigc/multimodal-generation/generation` | `qwen-audio-4-asr`（及别名 `qwen4-asr`）、`qwen-audio-3.1/3.0-asr-flash`：`input.messages[{role:'user',content:[{type:'input_audio',input_audio:{data:<data URI>}}]}]`；`parameters.format` 必填（`wav / mp3 / opus`），语种经 `parameters.language_hints`；响应取顶层 `text`（qwen-audio-4-asr）或 `output.text`（3.x） |
| 火山方舟 | —— | 数据面不提供，能力矩阵不开放 |

适配器按模型族路由（`resolveAsrRoute`）：`qwen-audio-*-asr` / `qwen4-asr` → 原生端点；其余 → 兼容 chat（qwen3-asr-flash）。不支持的音频格式（非 wav / mp3 / opus）在原生通道直接报 `INVALID_INPUT`。

预置：百炼 `qwen3-asr-flash / qwen-audio-4-asr`。

### 语音生成（tts）

| 厂商 | 端点 | 说明 |
|---|---|---|
| 百炼（qwen-audio-tts 系列） | `POST {apiRoot}/api/v1/services/audio/tts/SpeechSynthesizer` | 音频生成（官方「音频生成 API 参考」）：文本放 `input.text_prompt`，**不接收 voice/parameters**（声音由参考音频驱动，不支持系统音色）；仅非实时型号可用（`qwen-audio-3.1-tts-next` 实测可用；`qwen-audio-3.1-tts-flash` 为实时 WebSocket 专用型号，HTTP 通道报错） |
| 百炼（qwen-audio-4-tts） | `POST {apiRoot}/api/v1/services/audio/tts/SpeechSynthesizer` | 新一代音色驱动合成（含别名 `qwen4-tts`）：`input` 下 `text / voice / format / rate`（**不在 parameters 下**）；默认音色 `longanhuan_v4`；官方「Qwen-Audio-TTS HTTP API」 |
| 百炼（qwen3-tts 系列） | `POST {apiRoot}/api/v1/services/aigc/multimodal-generation/generation` | 音色驱动的语音生成，与图片生成同端点；`input.text` + `parameters.voice`（Qwen 音色如 `Cherry`，CosyVoice 音色无效）；响应同下 |
| 百炼（cosyvoice 系列） | `POST {apiRoot}/api/v1/services/audio/tts/SpeechSynthesizer` | CosyVoice（逐步下架）；音色/格式/语速在 `parameters` 下；预置音色按模型代际带后缀（v2 → `longxiaochun_v2`，v3 系 → `longxiaochun_v3`，适配器自动选择） |
| 火山方舟 | —— | 数据面不提供，能力矩阵不开放 |

适配器按协议路由表分流（`resolveTtsRoute`）：`qwen-audio-4*tts` / `qwen4-tts` → SpeechSynthesizer + `input.{text,voice,format,rate}`；其余 `qwen-audio-*tts*` → SpeechSynthesizer + text_prompt（无音色）；`qwen*tts*` → multimodal-generation + parameters 音色；其余（cosyvoice）→ SpeechSynthesizer + 代际音色。各路响应结构一致（`output.audio.data` 或 24h 有效直链，立即取回字节）。

预置：百炼 `qwen-audio-3.1-tts-next / qwen3-tts-flash / qwen3-tts-instruct-flash / cosyvoice-v3-flash / cosyvoice-v2 / qwen-audio-4-tts`（`qwen-audio-3.1-tts-flash` 为实时专用、`cosyvoice-v3.5-flash` 不存在，均不可用于 HTTP 通道）。

### 实时语音（realtime）

能力槽位 `capabilityModels.realtime`（设置页「实时语音模型」），同时支持能力模型插件条目（Bot 绑定条目 → 全局槽位，与其它媒体能力同一 `#resolve` 解析链）。实时语音是**双向流式**：不是一次性请求 / 响应，适配层契约抽象为**流式会话对象**（`packages/core/src/media/types.ts`）：

```ts
interface RealtimeSession {
  audioFormat: { input: RealtimeAudioFormat; output: RealtimeAudioFormat }; // 标准上下行 PCM 格式（采样率由适配器声明）
  ready: Promise<void>;                 // 服务端确认会话配置（session.updated）后 resolve
  sendAudio(pcmBase64: string): void;   // 上行 PCM16LE 单声道 Base64（采样率见 audioFormat.input）
  sendText(text: string): void;         // 注入用户文本消息
  events(): AsyncIterable<RealtimeSessionEvent>; // 标准化事件流
  close(): Promise<void>;               // 请求关闭并等关闭确认（超时强制断开）
}
type RealtimeSessionEvent =
  | { type: 'input-transcript'; delta; startMs?; endMs? }
  | { type: 'output-transcript'; delta; startMs?; endMs? }
  | { type: 'output-audio'; audioBase64; sampleRateHz?; startMs?; endMs? } // 采样率由适配器填（百炼 24000）
  | { type: 'usage'; usage: { seconds; activeSeconds?; pausedSeconds? } }
  | { type: 'error'; code?; message; recoverable }
  | { type: 'closed'; reason?; usage? }
  | { type: 'other'; eventType; raw };
```

**通用实时语音中间层**（`packages/core/src/media/realtime.ts`，2027-01-01）：厂商无关的会话驱动 `createRealtimeSession(ctx, protocol, params, options?)` 统一处理 WebSocket 连接、`ready` 结算、事件队列 / 异步迭代、关闭握手（发关闭帧等 `session.closed`，8 s 超时强制 `socket.close()`；服务端确认 `session.closed` 后若底层连接仍开着会主动断开）、关闭后发送保护与错误归类。厂商差异只写一份 `RealtimeProtocol` 描述：

```ts
interface RealtimeProtocol {
  inputAudio: RealtimeAudioFormat; outputAudio: RealtimeAudioFormat; // 标准 PCM 格式（驱动写入 session.audioFormat / output-audio.sampleRateHz）
  connect(): { url: string; headers?: Record<string, string> };       // 建连地址 + 握手参数（端点推导单点）
  sessionFrames(params, eventId): Record<string, unknown>[];          // 连接打开后的会话配置帧（如 session.update）
  audioFrame(pcmBase64, eventId): Record<string, unknown>;            // 上行音频帧
  textFrame(text, eventId): Record<string, unknown>;                  // 上行文本帧
  closeFrame?(eventId): Record<string, unknown>;                      // 关闭请求帧（缺省直接断连）
  interpret(raw): { ready?: boolean; events?: RealtimeSessionEvent[] }; // 下行帧 → 标准化事件
}
```

厂商协议参数的事实源是 shared `VENDOR_DESCRIPTORS[vendor].realtime`（`wsPath` / `auth` / `authKeyParam?` / `inputAudio` / `outputAudio` / `requiresWorkspaceDomain?`，配合 `capabilities` 含 `realtime`）；握手鉴权由 `buildRealtimeConnect` 按声明统一拼装（`bearer-header` → `Authorization: Bearer <key>` 请求头；`query-key` → 查询参数，供后续厂商使用）。

- **wss 特殊处理核查**：端点推导单点在适配器的 `connect()`（由实例生效根 host + 描述符 `wsPath` + model 查询参数生成，https→wss / http→ws；百炼公共根在连接前被 `INVALID_INPUT` 拒绝并提示填 `workspaceId`）；上行 / 下行帧与事件映射都在协议描述内；`testCapability('realtime')` 与 `openRealtimeSession` 走同一入口。
- **错误归类**：服务端 `error` 帧的 code / message 按鉴权（`PROVIDER_AUTH_FAILED`）/ 配额（`PROVIDER_QUOTA`）/ 限流（`PROVIDER_RATE_LIMITED`）/ 模型不存在或地域域名不支持（`INVALID_INPUT`，保留原文与原始 `details.code`）/ 其它（`PROVIDER_UNAVAILABLE`）分类，就绪前同时 reject `ready`；连接层 `error` / 就绪前 `close` 按原因里的 401/403 字样与鉴权关闭码区分鉴权失败，其余 `PROVIDER_UNREACHABLE`。**已知限制**：Node / Electron 内置 WebSocket 对握手 HTTP 401/403 只给空 `error` 事件 + close 1006，拿不到状态码，握手阶段鉴权失败只能归 `PROVIDER_UNREACHABLE`（服务端建连后发 `error` 帧时才能细分）。
- **就绪超时**：驱动不设 `ready` 超时（`ready` 由调用方 `withTimeout` 控制；`testCapability` 用 15 s，后续通话服务沿用）。
- **新增厂商接入**：在 `vendors.ts` 声明该厂商的 `realtime` 协议描述 + `capabilities` 含 `realtime`，适配器实现 `openRealtime`：按本仓库 `dashscope-realtime.ts` 的样式写 `RealtimeProtocol`（建连、会话帧、上下行帧、事件映射）并调用 `createRealtimeSession`；无需重写生命周期 / 错误归类 / 采样率标注。

应用内唯一入口：`MediaService.openRealtimeSession(params)`（走 `#resolve`：Bot 绑定条目 → `capabilityModels.realtime` → 实例 / Key → 适配器 `openRealtime`）；`testCapability('realtime', …)` 走「建连 → 等 `session.updated` → `session.close`」最小探测。

**百炼 qwen-audio-4-live**（官方「Qwen-Audio-Live WebSocket 接入 / 客户端事件 / 服务端事件」，2026-12-31）：

| 项 | 内容 |
|---|---|
| 端点 | `wss://{WorkspaceId}.{cn-beijing\|ap-southeast-1\|us-east-1}.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-4-live`（官方注明仅支持**业务空间专属域名**；协议描述在 `media/adapters/dashscope-realtime.ts`，参数取自 `VENDOR_DESCRIPTORS.dashscope.realtime`：`wsPath: '/api-ws/v1/live'` / `auth: 'bearer-header'` / 上行 16 kHz、下行 24 kHz PCM16LE / `requiresWorkspaceDomain: true`。在供应商实例或插件引擎实例中填 `workspaceId`（+ `region`）即可——两者都走 `resolveProviderBaseUrl` 推导业务空间专属根；手填的非公共 baseUrl 优先；公共根经 shared `isDashScopePublicBaseUrl` 判定后 `INVALID_INPUT` 并提示填写 workspaceId） |
| 鉴权 | 握手请求头 `Authorization: Bearer <API Key>` |
| 会话配置 | 连接后发 `{type:'session.update', event_id, session:{ model:'beta', modalities:['text','audio'], voice:'zhixia', delegation:{type:'none'}, instructions? }}`，等 `session.updated`；`delegation.type` 必填（本适配器固定 `none` 关闭任务委派） |
| 上行音频 | `{type:'session.input_audio.append', audio:<base64 PCM16LE 16kHz mono>}`（一帧推荐 ≤ 40ms = 1280 字节采样） |
| 上行文本 | `{type:'session.item.create', item:{type:'message', role:'user', content:[{type:'input_text', text}]}}` |
| 下行事件 | `session.input_transcript.delta` / `session.output_transcript.delta`（`delta,start_ms,end_ms`）；`session.output_audio.delta`（`delta` 为 base64 PCM16LE 24kHz mono）；`session.usage.updated`（`seconds/active_seconds/paused_seconds`）；`session.closed`（`reason,usage`）；`error`（`error.type/code/message/param`） |
| 关闭 | 发 `{type:'session.close', event_id}`，等 `session.closed`（适配器 8s 超时后强制断开） |

说明：`qwen-audio-3.1-live` 走同一 `/api-ws/v1/live` 通道（`session.model='qwen-audio-4.0-realtime-preview'`、`turn_detection:{type:'duplex'}`、`delegation:{type:'client'}`），适配器已兼容；`session.paused/resumed`、委派事件、`session.event` 等暂以 `other` 原样透出，不阻塞后续消费方接入。能力模型插件条目走百炼引擎实例时，实例凭据字段同样提供 `workspaceId`（选填）与 `region`（`DASHSCOPE_REGIONS` 下拉，选填），与设置页供应商实例同一口径推导专属根。

### 图片 / 视频生成（image / video，DEV-133 起插件条目唯一通道）

应用内的图片生成与视频生成实现已**整体移除**：内置厂商适配器不再挂 `generateImage` /
`submitVideo` / `videoStatus` / `cancelVideo`，`settings.capabilityModels` 没有 image / video
槽位，`media.generateImage / generateVideo / videoStatus` RPC 已删除。这两类能力由
**能力模型插件条目**承载：

- **执行型插件**（61 号）：插件子进程内实现厂商协议（`media` 契约的
  `generateImage` / `submitVideo` / `videoStatus` / `cancelVideo` 方法），宿主按条目调用。
  图片试点 `plugins/dashscope-t2i`（qwen-image 异步任务协议，DEV-124~DEV-130 已跑通）；
  仓库当前**不提供**视频生成插件包——视频条目由后续独立开发的插件实现（契约方法已就绪：
  `submitVideo` / `videoStatus` / `cancelVideo`）。
- **条目解析与全局槽位的关系**：image / video 无「条目 > 全局槽位」回退链——`MediaService`
  的解析是**条目路径 only**，Bot 未绑定可用条目即抛 `CAPABILITY_NOT_CONFIGURED`
  （文案插件导向：引导安装 / 启用插件并在 Bot 的插件能力里勾选），不再回落全局设置。
- **产物交付**：插件只返回引用（URL / 任务句柄），下载与落附件仍在 core 侧（工具
  `generate_image` / `generate_video` 的产物落盘、确定性投递、`output_dir` 写域、插件私有
  产物目录与 hostOwned 交付逻辑全部保留，DEV-131）。
- 安装期校验：数据型条目（绑 `engine`）声明 image / video 即拒装（`PLUGIN_INVALID`）；
  在装旧清单运行到这两类条目时由适配器能力检查给出 `NOT_IMPLEMENTED`，逐步收敛。

（历史参考：百炼 qwen-image 走 `{apiRoot}/api/v1/services/aigc/image-generation/generation`
异步任务、方舟 seedream 走 `/images/generations`、方舟 seedance 走
`/contents/generations/tasks`——端点细节现在住各自插件内，本篇不再维护厂商端点表。）

## 连通性测试（providers.test 带 capability）

每个能力 section 的「测试」先落盘配置与 Key，再发一次最小真实请求：

| 能力 | 探测 |
|---|---|
| chat | pi 注册表最小 ping（历史行为，不变） |
| embedding | 一次单词 embed |
| rerank | query + 2 条短文档 |
| multimodal | 内置 32×32 纯色 PNG + 「图中是什么」，返回非空文本即通过 |
| tts / asr | 一次最小生成（asr 用内置静音 WAV，返回 200 即通过） |

设置页的能力槽位只剩上表五行（DEV-133：image / video 槽位已删）。`testCapability` /
`#runProbe` 的 image / video 探针分支保留——`plugins.testCapabilityEntry`（条目级测试，
执行型插件条目仍可声明这两种能力）走同一探针实现。厂商卡片不带 capability 的测试
（如「更换 Key」）按对话探测；厂商未登记对话模型但能力配置引用了它时，按其能力配置
探测（校验 Key 有效性）。

供应商详情页的多 Key 列表每条 Key 带独立「测试」：`providers.test` 传 `keyIndex`
（`providers.list` 的 `keyPreviews` 下标）时，core 从密钥表解析该条 Key 作为本次探测
的覆盖值（停用的 Key 也允许显式测试，明文不出 core），探测路由与整体「测试连接」
相同；桌面端与 team-server 管理台共用这一语义。

## 记忆检索的重排接入

[04-memory.md](04-memory.md) 的混合检索在 RRF 融合后增加可选重排：融合 top-20 的条目以 `content` 为文档、检索问句为 query 调用 `media.rerank`，按重排结果取最终条数；未配置或调用失败时保持 RRF 顺序（重排永远不阻断检索）。更换重排模型不影响向量索引——重排不产生向量。

**成本控制（2027-01-01）**：
- **阈值前置**：kind 等廉价过滤全部落在重排之前；过滤后的候选数 ≥ `min(topK + RETRIEVAL_RERANK_MIN_MARGIN, RETRIEVAL_RERANK_CANDIDATES)`（默认 topK=8、余量 4 → 至少 12 条；阈值封顶在候选上限 20，topK > 16 时仍会在候选拿满 20 条时重排）才调用重排，否则直接用 RRF 本地排序。
- **入参截断与 top_n（统一下沉到 `MediaService.rerank`）**：所有调用方（记忆检索 / 显式 `memory.rerank` / `media.rerank` RPC）走同一入口——query 截断到 `RERANK_QUERY_MAX_CHARS = 512`、每条文档截断到 `RERANK_DOCUMENT_MAX_CHARS = 300`、只送前 `RERANK_MAX_DOCUMENTS = 20` 条文档、`top_n` 封顶 `RERANK_MAX_TOP_N = 8`（缺省也取上限）；返回的 `results[].index` 仍指向调用方原始文档下标。这四个常量是单一事实源（`shared/constants.ts`），`media.rerank` RPC 的入参 schema 用同值直接拒绝越界（query ≤ 512、单文档 ≤ 300、文档数 1–20、topN ≤ 8）。
- **反思路径关闭重排**：`reflection` 循环调 `memory.recall(..., { skipRerank: true })` 只走本地排序；run 注入与 `recall_memory` 工具仍可重排（受阈值约束）。
- **进程内缓存与并发合流**：LRU 200 条 / TTL 10 分钟（`media/rerank-cache.ts`，`MediaService` 持有，RPC 与记忆检索共用）。键 = 截断后 query 哈希 + 候选文档（截断后正文，顺序敏感）哈希 + top_n + 模型端点（实例 id + 模型 id + 生效 baseUrl）；正文变化或换模型 / 换端点必然换键。命中不请求厂商、不重复记账（命中结果不带 `usage`）；同 key 并发请求合流为一次厂商调用、只记一次账。`MediaService.clearRerankCache()` / `rerankCacheStats()` 供清理与诊断。
- **用量记账**：百炼 rerank 响应 `usage`（`total_tokens` 优先；为 0 或缺失时退回 `input_tokens`，非数值 / 负数视为未上报）解析为 `RerankResult.usage`，`MediaService` 记入 `usage_ledger.input_tokens`（`loop_type = memory`）；未上报 usage 时仍记 0。归属：run 注入与 `recall_memory` 工具把本次 bot / 会话 / run 透传进用量上下文；显式 `memory.rerank`（worker op，无归属）与 `media.rerank` RPC（绑定层固定 `{ loopType: 'memory' }`，不再是不记账的旁路）取 `media_` 前缀的合成 runId、bot / 会话为空。

## 新增厂商适配指南

1. `shared/domain/vendors.ts`：`vendorIdSchema` 增加厂商 id，登记 `VendorDescriptor`（名称、默认兼容根、apiRoot、**能力矩阵**、各能力预置模型、控制台地址）。
2. `core/media/adapters/`：实现 `VendorAdapter`，只挂该厂商提供的能力方法（image / video
   不在内置引擎承载范围，DEV-133）；共享工具在 `media/embeddings.ts`（OpenAI 兼容向量）、
   `media/vision.ts`（OpenAI 兼容图片理解）、`media/rerank.ts`（重排响应 / usage 解析与入参截断）。
3. `core/media/service.ts` 的 `ADAPTERS` 表登记一行。
4. 单元测试：适配器端点/载荷/响应解析（`media-adapters.test.ts`）+ 网关路由（`media-service.test.ts`）。

不做旧配置迁移：schema 变更后旧数据中的过时字段由 zod 剥离或回落默认值，用户按新结构重新配置即可。从预置移除的厂商（如 siliconflow）残留配置在设置读取时直接丢弃（`SettingsService` 的 `dropUnknownVendors`），避免严格枚举让设置加载失败。

## 插件条目（D124）

本文上述的全局槽位与厂商路径**原样保留**；D124 起模型另有第二条路：**插件条目**——插件以
`contributions.capabilityModels` 声明模型条目（一个模型一条，`engine` 绑定 core 内置引擎注册表
`MEDIA_ENGINES`），用户添加厂商账号实例（凭据入 secrets）、在 Bot 内勾选启用，运行时解析顺序
「条目 > 全局槽位 > 未配置」。机制、条目契约、实例模型与解析链的唯一事实来源是
**[60 号（能力模型插件化）](60-capability-model-plugins.md)**，本节不重复。由此，**新增厂商有两条路**：

1. **内置引擎（第一方代码，随应用发版）**：按上文「新增厂商适配指南」实现 `VendorAdapter` 并在
   `MEDIA_ENGINES` 注册引擎；既有全局槽位路径继续走 `ADAPTERS`（行为不变），该厂商的插件条目
   即可绑定新引擎。
2. **官方插件发条目（纯数据，不等发版）**：既有引擎覆盖的平台（如百炼 / 方舟）上新一个模型 =
   给 `plugins/` 对应数据包加一条 `capabilityModels` 条目并发插件版本，用户更新插件即用
   （内置先例：`plugins/dashscope` 阿里云百炼 13 条 / `plugins/volcengine-ark` 火山方舟 3 条；
   DEV-133 起两个数据包不再携带 image / video 条目——生成能力走执行型插件，如
   `plugins/dashscope-t2i` 图片试点）；
   全新平台协议必须先走第 1 条路，插件永远只是数据（执行型插件形态见 61 号，另册）。
