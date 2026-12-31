# 73 实时语音对话（像打电话一样与模型双向对话）

> 状态：**设计稿，待用户拍板（2026-12-31）；未实施**。现状章节基于 v0.6.37 工作树实测代码（含 2026-12-31 引入的实时语音能力模型中间层）。
>
> 用户原话：
> - 「现在应用添加了 实时语音对话 模型，是不是现在输入组件中的 语音对话 功能，就可以直接使用此模型了，不用再用语音识别+语音生成拼装了？」
> - 「我原来设想的 语音对话 功能就是像打电话一样跟模型对话」
> - 「写文档吧，完整梳理一下代码现状，语音输入功能还是要保留着，那个就是为了方便用户用说话的方式打字，本质还是发文本」
>
> 关联文档：[16-capability-models.md](16-capability-models.md)（能力模型与实时语音中间层）、[26-voice-input.md](26-voice-input.md)（语音输入）、[53-voice-conversation.md](53-voice-conversation.md)（现有拼装式语音对话）、[31-sensors.md](31-sensors.md)（传感器层）。

## 1. 目标与概念区分

### 1.1 三个概念（**写死，不能混用**）

| 名称 | 本质 | 链路 | 本次去留 |
|---|---|---|---|
| **语音输入** | 用说话的方式**打字** | 麦克风录音 → ASR 转写 → 文字填入输入框 → 用户编辑 / 发送（仍是发文本） | **保留，不动**（26 号） |
| **实时语音对话**（本设计，新） | **像打电话**一样和模型说话 | 麦克风 PCM 上行 → 实时语音模型（`realtime` 能力）→ 模型音频 PCM 下行直接播放；可随时打断 | **新建** |
| **拼装式语音对话**（53 号，现有） | 说一句、等文字回复、再播报 | 录音成段 → ASR → 文本消息发给原对话模型 → 文字回复落库 → 渲染层整段 TTS 播报（半双工） | **降级为回退路径**（实时语音模型未配置时仍可用）；是否保留由用户拍板（§12） |

术语提醒：本设计的 `media.realtime`（能力模型槽位，厂商 WebSocket 会话）与 Connect 的「realtime 令牌」（Centrifugo 频道鉴权，`apps/desktop/src/main/connect-realtime.ts`、`POST /api/v1/realtime/token`）**毫无关系**，只是英文同名。

### 1.2 目标

- 在输入坞提供「像打电话」的实时语音对话：**常开麦克风**、模型自行判断轮次（服务端 VAD / 端点检测）、下行走流式音频直接播放、用户随时开口打断。
- 直接调用 `realtime` 能力模型（首期百炼 `qwen-audio-4-live`，复用已有中间层 `MediaService.openRealtimeSession`），不再经 ASR → 对话模型 → TTS 拼装。
- 通话中的文字归档到当前对话（用户说了什么、模型答了什么），保持「对话全程以文字留痕」的既有取向。
- 保留语音输入（26 号）不动；`asr` / `tts` 槽位继续服务语音输入、语音消息和拼装式回退。

### 1.3 非目标（本期不做）

- 实时会话驱动 Bot 的工具 / 记忆 / Wiki / 任务（实时语音模型只看得到通话指令，不是 Bot 主模型）。
- 通话音频（录音文件）落库 / 落附件。
- 多路并发通话、群聊 / 项目组通话、多音色混合。
- 移动端 / 网页端通话（v1 仅桌面端；RPC 设计不排斥后续远程端）。
- 通话中同时运行原对话模型的轮次（两路模型同时出声）。
- 实时模型的上下文跨通话延续（每次通话新建会话）。

## 2. 现状梳理（代码实测）

### 2.1 能力模型层：`realtime` 槽位已经齐备

| 层面 | 现状（文件 / 符号） |
|---|---|
| 能力类型 | `packages/shared/src/domain/model-io.ts`：`MODEL_OUTPUT` 含 `'realtime'`；`EXCLUSIVE_MODEL_OUTPUTS = ['decision', 'realtime']`（含 `realtime` 的模型只能单独声明输出，候选筛选 `output ∋ realtime`，旧数据迁移为 `input:['text','audio'] / output:['realtime']`） |
| 厂商矩阵 | `packages/shared/src/domain/vendors.ts`：`realtime` 输出对百炼开放（`qwen-audio-4-live`），方舟为空 |
| 设置槽位 | `packages/shared/src/domain/types.ts`：`settings.capabilityModels.realtime`（`capabilityModels` 共 embedding / rerank / multimodal / asr / tts / realtime / decision 七键）；能力键 → 设置路径映射在 `domain/types.ts` |
| 设置目录 | `packages/shared/src/settings-catalog/items.ts`：条目 id `capability.realtime`，`store.paths = ['capabilityModels.realtime']`，`card: 'capability-model'` |
| inline setup | `packages/shared/src/domain/types.ts`：`setupRequirementSchema` 的 `capability-model` 枚举**已含 `'realtime'`** —— 渲染层 `chatSession.requestCapabilitySetup('realtime')` → `SetupRequiredCard` → `CapabilityModelSection` 可直接复用 |
| 桌面端设置 UI | `apps/desktop/src/renderer/src/lib/features/settings/capability-keys.ts` 已含 `'realtime'`；`ModelConfigDetail.svelte` 渲染槽位（`ModelSelectField` + 保存 + 测试）；`testSlot(capability)` 调 `settingsStore.test(provider, model, capability)` → RPC `providers.test` 带 `capability`；i18n 已有 `settings.capabilityTitle.realtime` / `settings.capabilityHint.realtime` / `settings.capability.realtime` 等中英双语文案 |
| 能力探测 | `providers.test`（`capability: 'realtime'`）→ `MediaService.testCapability('realtime', …)` → `adapter.openRealtime(ctx, model, {})` → `withTimeout(session.ready, 15_000)` → `session.close()`（最小「建连 → 等 `session.updated` → 关闭」探测，不产生音频） |

**结论：模型配置、候选筛选、探测和 inline setup 都已经就绪，不需要新的能力槽位或设置目录条目。**

### 2.2 媒体网关与实时语音中间层（已实现，未接消费方）

契约（`packages/core/src/media/types.ts`）：

```ts
interface RealtimeSessionParams { instructions?: string; voice?: string; modalities?: ('text'|'audio')[] }
type RealtimeSessionEvent =
  | { type: 'input-transcript'; delta; startMs?; endMs? }
  | { type: 'output-transcript'; delta; startMs?; endMs? }
  | { type: 'output-audio'; audioBase64; startMs?; endMs? }
  | { type: 'usage'; usage: { seconds; activeSeconds?; pausedSeconds? } }
  | { type: 'error'; code?; message; recoverable }
  | { type: 'closed'; reason?; usage? }
  | { type: 'other'; eventType; raw };
interface RealtimeSession {
  ready: Promise<void>;
  sendAudio(pcmBase64: string): void;  // 上行 16 kHz / 16-bit / 单声道 PCM（Base64）
  sendText(text: string): void;
  events(): AsyncIterable<RealtimeSessionEvent>;
  close(): Promise<void>;
}
// VendorAdapter.openRealtime?(ctx, model, params): Promise<RealtimeSession>
```

- 单点入口：`MediaService.openRealtimeSession(input, usage?, resolve?)`（`packages/core/src/media/service.ts`）——走与其它媒体能力相同的 `#resolve` 解析：Bot 绑定能力模型条目（引擎 + 插件实例，可带 `workspaceId` / `region`）→ 全局槽位 `capabilityModels.realtime` → 实例 / Key → 适配器 `adapter.openRealtime`；两条路径都可用。开通时调 `#recordUsage` 记一行账（token 记 0、`costUsd: null`）。
- 通用中间层（`packages/core/src/media/realtime.ts`，2027-01-01 抽离）：
  - 会话生命周期由 `createRealtimeSession(ctx, protocol, params, options?)` 统一驱动：解析 `ctx.webSocketImpl ?? globalThis.WebSocket`、等 `open` 发配置帧、`session.updated` 结算 `ready`、事件队列 / 异步迭代、`close()` 关闭握手（缺省 8 s 超时强制 `socket.close()`；服务端确认 `session.closed` 后若连接还在会主动断开，避免残留）、关闭后发送忽略、发送异常包成 `PROVIDER_UNREACHABLE`。
  - 厂商差异只写 `RealtimeProtocol` 描述：`connect()`（地址 + 握手参数）、`sessionFrames()`、`audioFrame()` / `textFrame()` / `closeFrame()`、`interpret(raw)`（下行帧 → 标准化事件 / `ready`）；`inputAudio` / `outputAudio` 声明标准 PCM 格式，驱动返回 `session.audioFormat` 并给 `output-audio` 事件自动补 `sampleRateHz`。
  - 握手鉴权由 `buildRealtimeConnect(auth, apiKey, url, authKeyParam?)` 统一拼装：`bearer-header`（`Authorization: Bearer …`）或 `query-key`（查询参数，少数厂商）。
  - 错误归类（`realtimeErrorFromEvent`）：服务端 `error` 帧的 code / message 命中鉴权 → `PROVIDER_AUTH_FAILED`、配额 → `PROVIDER_QUOTA`、限流 → `PROVIDER_RATE_LIMITED`、模型不存在 / 地域域名不支持 → `INVALID_INPUT`（保留厂商原文与 `details.code`），其余 `PROVIDER_UNAVAILABLE`（就绪前失败同时 reject `ready`）；连接层 `error` / 就绪前 `close` 按原因里的 401/403 鉴权字样、关闭码（4001/4003/4401/4403、1008+鉴权原因）区分鉴权失败，其余 `PROVIDER_UNREACHABLE`。**已知限制**：Node / Electron 内置 WebSocket 对握手 HTTP 401/403 只给空 `error` 事件 + close 1006，拿不到状态码，握手阶段鉴权失败只能归 `PROVIDER_UNREACHABLE`（除非服务端在连接建立后发 `error` 帧）。
  - 厂商协议参数的事实源是 `VENDOR_DESCRIPTORS[vendor].realtime`（shared `vendors.ts`：`wsPath` / `auth` / `authKeyParam?` / `inputAudio` / `outputAudio` / `requiresWorkspaceDomain?`）与 `capabilities`（含 `realtime`）。
- 百炼协议描述（`packages/core/src/media/adapters/dashscope-realtime.ts`；`dashscopeAdapter.openRealtime` 一行转发到通用驱动）：
  - 仅接受 `^qwen-audio-[\w.-]*-live$`（`isRealtimeLiveModel`）；`qwen-audio-4-live` 与 `qwen-audio-3.1-live` 都走同一通道。
  - 端点由实例生效根（`resolveProviderBaseUrl`）的 host + 描述符 `wsPath` 推 `wss://{host}/api-ws/v1/live?model=<model>`（`dashscopeRealtimeUrl`）；公共根经 shared `isDashScopePublicBaseUrl` 判定后抛 `INVALID_INPUT`，提示填业务空间专属域名 / `workspaceId`。供应商实例与插件引擎实例（`workspaceId` + `region` 字段）都走同一个 `resolveProviderBaseUrl` 推导；手填的非公共 baseUrl 优先。
  - 鉴权：`bearer-header`（`Authorization: Bearer <apiKey>`）；测试注入 `ctx.webSocketImpl`，缺省用 `globalThis.WebSocket`。
  - 会话配置：`open` 后发 `session.update`（`qwen-audio-4-live`：`session.model = 'beta'`、`delegation: { type: 'none' }`、默认 `voice: 'zhixia'`、`modalities` 默认 `['text','audio']`、可带 `instructions`；`qwen-audio-3.1-live`：`model = 'qwen-audio-4.0-realtime-preview'`、`turn_detection: { type: 'duplex' }`、`delegation: { type: 'client' }`）；等 `session.updated` 时 `ready` resolve。
  - 上行：`sendAudio` 发 `session.input_audio.append`（`audio` = base64 PCM16LE 16 kHz 单声道，文档建议单帧 ≤ 40 ms）；`sendText` 发 `session.item.create`。
  - 下行：`session.input_transcript.delta` / `session.output_transcript.delta` / `session.output_audio.delta`（base64 PCM16LE **24 kHz** 单声道，事件自动带 `sampleRateHz: 24000`）/ `session.usage.updated` / `session.closed` / `error`；未识别事件走 `other`。
  - 关闭：发 `session.close` 等 `session.closed`，8 s 超时强制断；断线 / 错误会推 `error` / `closed` 并结束事件流。
- **未被任何消费方使用**：全仓只有 `MediaService`、单测（`packages/core/test/unit/media-adapters.test.ts`、`media-service.test.ts`）和 `testCapability` 引用 `openRealtime` / `openRealtimeSession`。

### 2.3 渲染层输入坞：两条语音链路现状

输入坞在 `apps/desktop/src/renderer/src/lib/features/chats/Composer.svelte`（右侧按钮组从左到右：语音对话入口 → 录音胶囊 / 空输入语音键 → 发送键）。

**A. 语音输入（26 号，保留）**

- 入口：空输入且无队列时右侧的语音键（`AudioLines` 图标，`data-testid="composer-voice-start"`，`aria-label` = `composer.voiceStart`）。
- 点击 `startRecording()`：先 `settingsStore.isCapabilityReady('asr')`，未就绪 `requestAsrSetup()`（`chatSession.requestCapabilitySetup('asr')`）；否则 `acquireRecording()`（隐私总闸 `sensors.state.microphone.enabled` → `sensors.ensureAccess('microphone')` TCC 门 → `sensors.open('microphone')` → `startVoiceRecording(stream, onLevel)`）。
- 录音中按钮变胶囊（`data-testid="composer-recording"`，■ + `m:ss` + 点点动画）；再点或 60 s 到点 `finishRecording(true)` → `active.stop()` 得 `VoiceRecording { blob, base64(WAV), durationMs }` → `transcribeIntoComposer`：`core.call('media.transcribeSpeech', { audioBase64, audioMime: 'audio/wav' })` → 文本 `insertContent` 进编辑器（已有文字加前导空格），**不自动发送**。
- Esc / 卸载 / 切会话取消。缺设置 / 识别为空 / 失败各有 toast（`composer.voiceNoSpeech`、`composer.voiceTranscribeFailed` 等）。
- 录音管线 `voice-recorder.ts`：`getUserMedia`（约束见下）→ `AudioContext({ sampleRate: 16000 })` → AudioWorklet `voice-capture-worklet.js`（`?url&no-inline`，规避 CSP `script-src 'self'` 拦内联/blob）→ PCM Float32 累积 + RMS 电平（50 ms 节流回调 `onLevel(levelToHeight(level))`）→ 停止时拼 Int16 单声道 WAV（44 字节头）并 base64；常量 `MAX_RECORDING_MS = 60_000`、`MIN_RECORDING_MS = 500`、`SAMPLE_RATE = 16_000`。**只在 stop 时一次性编码 WAV，没有流式输出**。
- 传感器层：`apps/desktop/src/renderer/src/lib/sensors/`（`hub.ts`、`microphone.ts`、`sensors.svelte.ts`）——`MICROPHONE_CONSTRAINTS` 全是软约束（`channelCount ideal 1`、`echoCancellation`、`noiseSuppression`、`autoGainControl`），设备不可用时回退系统默认设备并 `fellBack` 提示；隐私总闸关闭时 `hub` 直接停掉已打开流。TCC 授权弹框走主进程（`sensors.ensureAccess`），文档见 26 / 31 号。

**B. 拼装式语音对话（53 号，D106，现有）**

- 入口：发送键左侧的 `Speech` 图标按钮（`data-testid="composer-voice-mode-entry"`，文案 `voiceMode.entry` =「语音对话」）；`enterVoiceMode()` 先预检 `isCapabilityReady('asr')` 再 `isCapabilityReady('tts')`（缺哪个置哪张设置卡），都就绪才进入。
- 进入：`voiceMode.enter(conversationId)`（`voice-mode.svelte.ts` 模块级单例）+ `syncCoreVoiceMode(conversationId, true)` → RPC `conversations.setVoiceMode`（`packages/core/src/rpc/bindings.ts`）→ `orchestrator.setVoiceMode`（连接作用域 `currentRpcConnection()`；连接断开由 `process-entry.ts` 的 app-port close 回调 `releaseVoiceModeConnection` 清理）。`voiceMode` 记录 `ownerConversationId`，主聊天与卡片对话两个 Composer 并存时只有归属实例接管（`voiceModeOwned`）。
- 界面：`VoiceModeBar.svelte` 在输入坞原位替换；四态 `VoiceUiPhase = idle | recording | transcribing | speaking`（`nextVoicePhase` / `escapeActionForVoiceMode` / `micIntentFor`）；录音复用 `acquireRecording`；端点检测状态机 `feedEndpointLevel`（阈值 `SPEECH_LEVEL_THRESHOLD = 0.2`、静音 3 s → `sendReady` 绿键 + 2 s 自动发送 `createAutoSendCountdown`、5 s 未说话自动取消 `NO_SPEECH_CANCEL_MS`）。
- 发送：`stopVoiceModeRecording` → `sendVoiceRecording`（`voice-send.ts`）→ `media.transcribeSpeech` → WAV 经 `composerDrafts.uploadFiles` 作附件 → `chatSession.send(conversationId, 文本, { attachmentIds, voiceMode: true })` → core `messages.send` 记 `origin: 'voice'`（`packages/core/src/domain/messages.ts`）；orchestrator 给对话轮注入 `<voice_conversation>` 回复规则（`agent/context/system-prompt.ts`，对话轮才注入），Bot 回复记 `origin: 'voice'`（`orchestrator.ts`）。「语音消息 = 转写文本 + WAV 音频附件」。
- 播报：`Composer.svelte` 订阅消息事件 / 扫描消息列表水位，`collectAnnounceEntries`（`announceEntryFor` 过滤当前会话可见 Bot 文本、排除 `origin:'task'`）→ `createAnnounceQueue` → `speech-audio.svelte.ts` 缓存音频（LRU）并仲裁播放；合成走 `media.synthesizeSpeech`（`format: 'mp3'`，`loopType: 'voice_reply'`），`extractSpeechText` 剥 Markdown 并截断 2000 字；`Audio` 播放。
- 打断：`voice-barge-in.ts` 的 `createBargeInMonitor`（播报播放 500 ms 后 `sensors.open('microphone')` 开一路带回声消除的监听流，AnalyserNode RMS ≥ 0.2 持续 200 ms → 停播清队并起录音；仅 `permission === 'granted'` 时武装）。**这是半双工**：录音时停播、播报时另开监听流。
- 记账：`loopTypeSchema`（`packages/shared/src/domain/types.ts`）已有 `'voice_input'`（转写）与 `'voice_reply'`（播报）；`bindings.ts` 的两条 media RPC 分别传 `loopType: 'voice_input' / 'voice_reply'`。
- i18n：`voiceMode.*` 约 24 个 key（zh-CN / en-US 同位置同序，`locales.test.ts` 强制）；`composer.voice*` 为语音输入文案。

### 2.4 RPC 与事件通道现状

- 渲染层 ↔ core：birpc over `MessagePort`（主进程经 `core-port` 交付端口，`apps/desktop/src/renderer/src/lib/rpc/client.svelte.ts`），`core.call(method, input)` 为请求 / 响应，`core.onEvent(name, handler)` 订阅事件；web / 远端走 `ws-transport.ts` / `authed-transport.ts`，同一套 `RpcClient`。
- core 侧：`createRpcServer`（`packages/core/src/rpc/server.ts`）提供 `pushEvent(name, payload)`；`process-entry.ts` 的 `wireEventBridge` 把 `EventBus` 上所有 `RPC_EVENT_NAMES` 广播到**所有** app-port（`app-port-registry.ts` 的 `pushEvent` 遍历已绑定的 server——多窗口 / 多客户端时每个渲染端都会收到同一事件）。事件名与 schema 在 `packages/shared/src/rpc/events.ts`（`rpcEventSchemas` / `RPC_EVENT_NAMES`）。
- 连接作用域：`packages/core/src/rpc/connection-scope.ts` 的 `withConnectionScope` / `currentRpcConnection` 给每个 app-port 一个 `connectionId`；`process-entry.ts` 端口 close 时 `releaseVoiceModeConnection(connectionId)` 清掉该连接残留的会话级即时态。**新增长会话必须挂同一清理点**。
- 方法白名单：`packages/shared/src/rpc/methods.ts` 的 `APP_METHODS` 字面量元组列出所有 app RPC（`media.synthesizeSpeech` / `media.transcribeSpeech` / `media.rerank` / `media.understandImage` 在其中）；team-server 的方法策略表在编译期穷举分类（私有仓），新增方法要同步分类。
- preload（`apps/desktop/src/preload/index.ts`）只暴露平台能力（dialog / sensors / chat 窗口等），**不暴露 API Key 或 core 密钥**；API Key 只在 core 的 `SecretsService` 内使用。

### 2.5 记账

- `loopTypeSchema` 现有 `voice_input` / `voice_reply`，**没有实时语音通话的 loopType**。
- `MediaService.openRealtimeSession` 已在开通时写一行用量（`loopType` 由调用方传），但 `usage` 事件里的 `seconds` 目前没有落账（账本无秒数列、`costUsd` 恒 null）。

### 2.6 缺口清单（本设计要补的）

1. **没有实时会话 RPC / 事件通道**：`media.*` 只有合成 / 转写；`APP_METHODS`、`bindings.ts`、`rpc/events.ts` 都没有 realtime。
2. **没有会话宿主**：`RealtimeSession` 由适配器返回、事件流是 `AsyncIterable`，需要一个持有者负责泵事件、按连接回收、限制并发。
3. **渲染层没有流式采集 / 流式播放**：现有 `voice-recorder.ts` 只在 stop 时编码 WAV；没有 PCM 实时上行 worklet、没有流式下行 PCM 播放器（ring buffer）、没有全双工回声 / 打断策略。
4. **没有通话 UI / 状态机**：`VoiceModeBar` 是半双工四态，不是通话条；没有挂断 / 静音 / 通话计时 / 连接中 / 断线提示。
5. **没有会话归档**：实时模型的转写文本不会进消息列表；`origin` 枚举没有实时通话值；`loopType` 缺实时通话项。
6. **契约小缺口**：`output-audio` 事件没带采样率（下游只能硬编码百炼 24 kHz）；「用户开始说话」没有标准化事件（只能从 `input-transcript` 或本地 AEC 推断）。
7. **多窗口事件广播**：`AppPortRegistry.pushEvent` 广播到所有窗口，实时音频事件需要按连接定向（或至少只由持有 `sessionId` 的窗口消费）。
8. **远端 / web**：`APP_METHODS` 新方法需要在 team-server 方法策略里归类；v1 可先限制桌面端入口。

## 3. 推荐方案总览

**一句话**：通话会话放在 core（`RealtimeCallService` 持有 WebSocket 与 `RealtimeSession`），渲染层经既有 RPC 通道上行 PCM 帧并订阅事件、用 AudioWorklet 实时播放下行 PCM；通话入口在输入坞原位变成通话条；通话结束后把双方转写文本按 `origin: 'realtime_voice'` 写回当前对话。

```
渲染层（Composer / RealtimeCallBar）
  │ 采集 worklet 16 kHz PCM → base64（20–40 ms 一帧）
  │ 播放 worklet 环形缓冲（24 kHz PCM，可即时清空）
  │
  ├─ core.call('media.realtime.open', { conversationId, ... })
  ├─ core.call('media.realtime.appendAudio', { sessionId, pcmBase64 })  （高频、单向）
  ├─ core.call('media.realtime.close', { sessionId })
  └─ core.onEvent('media.realtime.event' / 'media.realtime.audio')   （下行）
        │
core：RealtimeCallService（连接作用域，端口关闭即 close）
  ├─ MediaService.openRealtimeSession（已有：槽位解析 → 百炼适配器 → WebSocket）
  ├─ 事件泵：AsyncIterable → pushEvent（转写 / 用量 / 错误 / 关闭 → 低频事件；音频 → 高频事件）
  └─ 转写归档：input/output transcript → 消息列表（origin: 'realtime_voice'）
```

### 3.1 会话放哪：core 托管（推荐）

| 方案 | 结论 | 理由 |
|---|---|---|
| **A. core 托管 WebSocket，渲染层经 RPC 传 PCM（推荐）** | 采用 | API Key 只在 core 的 `SecretsService`，渲染层零接触；复用已实现的 `MediaService.openRealtimeSession` / 适配器 / `testCapability`；会话生命周期挂连接作用域（reload / 崩溃自动关闭）；将来远端 / 手机端走同一套 RPC 也能用 |
| B. 渲染层直连厂商 WebSocket | 否 | 渲染端拿不到 Key；需要把适配器协议复制到前端（双份协议代码） |
| C. 主进程代理 WebSocket（core 发一次性令牌给 main） | 否 | 多一套令牌签发与转发链路，收益仅是少一跳 RPC；core 就在本机，MessagePort 一跳延迟可忽略 |

代价：音频双向多经一次本机 MessagePort（上行 16 kHz PCM16 = 32 KB/s 裸数据、base64 43 KB/s；下行 24 kHz = 48 KB/s 裸、base64 64 KB/s）。以 40 ms 帧计上行 ~25 帧/s、下行事件 25–50 次/s，量级很小；若实测 RPC / 事件队列抖动，可把下行音频在 core 侧按 20–40 ms 合并（见 §4.3 风险开关）。

### 3.2 推荐方案与备选：实时模型直接对话（方案 A）vs 混合（方案 B）

- **方案 A（推荐）：实时模型自己听和说，通话结束后 / 每轮把转写写回对话。** 与「打电话」直觉一致，延迟最低；不再跑原对话模型。
- **方案 B（备选，不推荐）：实时会话只负责听说，文字交原对话模型。** 现行 `RealtimeSession` 契约只提供「整段会话」的输出（模型自己生成音频），没有「只要 ASR 流 + 文字注入后让另一个模型输出音频」的能力；要做得有流式 ASR + 流式 TTS（百炼目前只有整段 HTTP ASR/TTS 与实时语音模型），等于重写两条能力。若坚持「实时只听说」，本质上等于退回 53 号拼装模式，本期不做；留作 P5+ 评估。
- **折中**：通话期间只走实时模型；**通话结束**可选由原对话模型对通话记录做一次总结（或用户随后在对话里继续打字时，主模型能看到归档的转写消息）。本期不做自动总结。

## 4. 架构与职责边界

### 4.1 core：`RealtimeCallService`

新增 `packages/core/src/media/realtime-call.ts`（或 `packages/core/src/realtime/`），由 `createCoreServices` 装配并注入 `start.ts` 的 `services`。

状态：`Map<sessionId, CallEntry>`，`CallEntry = { sessionId, connectionId, conversationId, session: RealtimeSession, model, createdAt, lastActivityAt, closing }`。

职责：

1. **open**：`currentRpcConnection()` 取连接 id → 若该连接已有活跃通话则拒绝（`INVALID_INPUT`「已有通话进行中」或自动先关旧的？见 §5）→ 组装 `RealtimeSessionParams`（`instructions`、`voice`、`modalities`）→ `services.media.openRealtimeSession(params, { conversationId, loopType: 'realtime_voice' })` → `await withTimeout(session.ready, 15_000)`（与 `testCapability` 同口径；超时则 `close()` 并抛 `TIMEOUT`）→ 注册 entry → 启动事件泵 → 返回 `{ sessionId, model, voice }`。
2. **事件泵**：`for await (const event of session.events())` 按事件类型分发（见 §4.3）；收到 `closed` / 流结束则收口（删 entry、推 `closed` 事件、触发归档收尾）。
3. **appendAudio / sendText**：校验 `sessionId` 属于 `currentRpcConnection()`（防跨连接冒用）；`session.sendAudio(pcmBase64)`；对帧长做上限校验（如 ≤ 32 KB base64，约 80 ms；超限 `INVALID_INPUT`）。
4. **close**：幂等；`session.close()` 并等完成（适配器 8 s 超时）；收口清理 entry；归档收尾。
5. **连接断开清理**：`process-entry.ts` 的 app-port close 回调里追加 `services.realtimeCalls?.releaseConnection(connectionId)`（与 `releaseVoiceModeConnection` 并列）；`createCoreServices().close()` 时关闭全部会话。
6. **并发限制**：全局同一时刻只允许 1 路通畅（麦克风独占；多窗口不抢麦）；连接级同样 1 路。第二个 open 直接报错而不是抢占。
7. **超时 / 上限**：`MAX_CALL_MS`（建议 30 分钟，可后续设置化）：到点 core 主动 `close()` 并在关闭事件里带 `reason: 'max_duration'`；空闲策略见 §5。

### 4.2 RPC 方法（`packages/shared/src/rpc/methods.ts` + `APP_METHODS` + `packages/core/src/rpc/bindings.ts`）

| 方法 | 入参 | 出参 | 说明 |
|---|---|---|---|
| `media.realtime.open` | `{ conversationId?: string; instructions?: string; voice?: string; modalities?: ('text'\|'audio')[]; model?: string }`（`instructions` ≤ 8 KB） | `{ sessionId: string; model: string }` | 返回即已 `ready`（已等 `session.updated`）。`conversationId` 仅用于归档 / 文案，不触发对话轮。缺配置抛 `CAPABILITY_NOT_CONFIGURED`（带 `setup` 便于设置卡），鉴权失败 `PROVIDER_AUTH_FAILED`，连不上 / ready 超时 `PROVIDER_UNREACHABLE` / `TIMEOUT` |
| `media.realtime.appendAudio` | `{ sessionId: string; pcmBase64: string }`（≤ 32 KB base64） | `okOutput` | 高频、无额外副作用；session 不存在 / 不属本连接 → `NOT_FOUND` / `FORBIDDEN` |
| `media.realtime.sendText` | `{ sessionId: string; text: string }` | `okOutput` | 注入一条用户文本（备用 / 测试） |
| `media.realtime.close` | `{ sessionId: string }` | `okOutput` | 幂等；等适配器 `session.close()` 返回后回 |

- 新增方法名要加入 `APP_METHODS`（字面量元组，team-server 策略表编译期穷举）；远端 / 手机端若开放在 team-server 私有仓同步归类。v1 可在入口侧仅桌面端显示。
- RPC 只走 `core.call` 请求 / 响应；**音频与事件不走 RPC 返回值**，走事件通道（下一个节）。

### 4.3 事件协议（`packages/shared/src/rpc/events.ts`）

新增两类事件，克制地分开「音频热路径」与「低频事件」：

```ts
// 低频：转写 / 用量 / 错误 / 关闭
'media.realtime.event': z.object({
  sessionId: z.string(),
  event: z.discriminatedUnion('type', [
    z.object({ type: z.literal('input-transcript'), delta: z.string(), startMs: z.number().optional(), endMs: z.number().optional() }),
    z.object({ type: z.literal('output-transcript'), delta: z.string(), startMs: z.number().optional(), endMs: z.number().optional() }),
    z.object({ type: z.literal('usage'), seconds: z.number(), activeSeconds: z.number().optional(), pausedSeconds: z.number().optional() }),
    z.object({ type: z.literal('error'), code: z.string().optional(), message: z.string(), recoverable: z.boolean() }),
    z.object({ type: z.literal('closed'), reason: z.string().optional(), seconds: z.number().optional() }),
  ]),
})
// 高频：下行音频（一条 delta 一条事件；帧大小由厂商决定，约 20–40 ms）
'media.realtime.audio': z.object({
  sessionId: z.string(),
  audioBase64: z.string(),
  sampleRateHz: z.number(),   // 百炼 qwen-audio-4-live = 24000；适配器填，渲染层不硬编码
  startMs: z.number().optional(),
  endMs: z.number().optional(),
})
```

- **定向推送**：`AppPortRegistry.pushEvent` 目前广播到所有 app-port。实时通话事件建议给 `AppPortRegistry` 增加按连接定向的 `pushEventTo(connectionId, name, payload)`（事件泵直接用 `connectionId`），避免音频广播到其它窗口 / 配对客户端；最低限度也要保证 payload 里的 `sessionId` 只有持有它的窗口认识（其它窗口直接忽略）。推荐做定向，改动集中在 `app-port-registry.ts` + 事件泵。
- **队列背压**：事件泵对 `output-audio` 连续入队；若实测 MessagePort 事件堆积（可用事件泵内计数 + 每 N 秒日志观测），在 core 侧把 ≤ 40 ms 的连续 `output-audio` 合并成一条事件再推（方案保留，不在 P1 做）。
- **适配器契约小扩展**（`packages/core/src/media/types.ts`、`dashscope.ts`）：
  1. `output-audio` 事件加可选 `sampleRateHz`（默认 24000）——渲染层按它配 `AudioContext` / 播放 worklet，不写死厂商采样率；
  2. 新增标准化事件 `{ type: 'user-speech-started' }`（或复用 `input-transcript` 的首个 delta 时间点）：用于全双工打断时清空本地播放缓冲；百炼若不发独立事件，由适配器在收到 `input-transcript` 且 `start_ms` 变化时合成；
  3. `usage` 秒数进账本（见 §4.6）。
- 事件与 `RPC_EVENT_NAMES` 同步：`events.ts` 新增 schema → `RPC_EVENT_NAMES` 自动包含 → `wireEventBridge` 自动桥接（`process-entry.ts` 与 `create-core.ts` 都是遍历 `RPC_EVENT_NAMES`）。需同步 `packages/shared` 构建（`pnpm --filter @kepcup/shared build`）。

### 4.4 渲染层音频管线（新增 `apps/desktop/src/renderer/src/lib/features/realtime-voice/`）

**采集（上行）**

- 新 worklet `realtime-capture-worklet.js`（同源独立资源 `?url&no-inline`，遵守 CSP `script-src 'self'`，与 `voice-capture-worklet.js` 同款约束）：AudioWorkletProcessor 收集 128 帧块，攒到 20 ms（320 样本 @ 16 kHz）或 40 ms（640 样本）postMessage `Int16Array` buffer（transferable）。
- 主线程：`Int16` → base64（优先 `Uint8Array.prototype.toBase64`，无则分块 `btoa`）→ `core.call('media.realtime.appendAudio', { sessionId, pcmBase64 })`。**不 await 串行**（连续调用即可；需要防帧乱序 / 积压时按帧序号丢弃过旧帧——上行帧有顺序但无时间戳，v1 直接 append）。
- 复用 `sensors.open('microphone')` 拿流（含 `echoCancellation / noiseSuppression / autoGainControl` 约束与隐私总闸 / TCC）；不复用 `voice-recorder.ts` 的收集器（那是「录完整段再编码 WAV」），只在同一个 `acquire` 许可链下新建 `startRealtimeCapture(stream, onFrame, onLevel)`：返回 `stop()`；麦克风静音键 = 暂停发送帧（保持流不中断，避免频繁开关触发设备抖动）。
- 电平（RMS）用于通话条波形：worklet 帧里带 level（与 `voice-recorder` 的 `onLevel` 同口径，经 `levelToHeight`）。

**播放（下行）**

- 新 worklet `realtime-playback-worklet.js`：自带环形缓冲（约 0.5 s 容量），主线程 `postMessage({ type:'push', pcm: Int16Array, sampleRateHz })` 写入；processor 以 `AudioContext.sampleRate` 或按块重采样到 24 kHz 输出；`reset()` 立即清空缓冲（打断 / 挂断时用）。
- `AudioContext({ sampleRate: 24000 })`（按首个 `media.realtime.audio` 的 `sampleRateHz` 建；设备不支持时降级用默认采样率 + 线性插值重采样）。
- 抖动缓冲：首帧到达后攒 ~60–80 ms 再开始播，避免咔嗒；后续保持 40–80 ms 水位；缓冲低于 10 ms 时静默（不补零噪声），高于 300 ms 时丢帧追平（或等待服务端）。
- 打断（barge-in）：全双工下麦克风常开、模型自己判断何时停；本地要做的只有**尽快静音**：
  1. 收到 `media.realtime.event` 的 `user-speech-started`（新增标准化事件）或 `input-transcript` delta 开始（模型被用户抢话）→ 调播放 worklet `reset()` 清空未播缓冲；
  2. 兜底：本地 AEC 电平监测（复用 `voice-barge-in.ts` 的阈值思路：`SPEECH_LEVEL_THRESHOLD` 0.2、持续 150–200 ms）触发 `reset()`；仅在播放期间武装；阈值 / 时长真机可调。
  3. 不再需要 53 号那套「停播 → 清播报队列 → 重新开一路录音流」的半双工切换。

**回声与设备**

- 麦克风约束必须保留 `echoCancellation: true`（常开麦克风 + 外放时 AEC 是硬要求）；蓝牙耳机 / 外放在 macOS 与 Windows 上表现不同，**必须真机验证**（见 §11）。
- 若真机 AEC 不足导致自打断，降级选项：通话条提供「按住说话」模式（淡出播放期间不采集，松开恢复上行——半双工实时会话），或提高本地打断阈值。默认仍全双工。

### 4.5 会话生命周期与状态机

渲染层纯状态机（新 `realtime-call.svelte.ts`，不依赖 DOM，便于单测，风格对齐 `voice-mode.svelte.ts`）：

`RealtimeCallState = 'idle' | 'connecting' | 'active' | 'closing' | 'error'`；`active` 子态 `subPhase = 'listening' | 'user-speaking' | 'model-speaking'`（由事件与本地电平派生，只影响文案 / 波形）。纯转移表函数（如 `nextCallPhase(phase, event)`）+ 事件解释函数（把 `media.realtime.event` 映射成转移）。

| 时机 | 行为 |
|---|---|
| 进入 | 预检 `isCapabilityReady('realtime')`（未配置 → `requestCapabilitySetup('realtime')`，不进通话）；会话有前台 run 进行中 → 提示等待或禁用入口（推荐禁用，避免两路模型同时说话）；麦克风门（同 `acquireRecording`：总闸 → TCC → open）；`core.call('media.realtime.open', { conversationId })` → 拿到 `sessionId` 后起采集 worklet、建播放 worklet → `active` |
| 建连失败 / ready 超时（15 s） | 提示错误（`errorText(code, t('realtimeCall.connectFailed'))`）+ 打开设置深链（认证 / 配置类）；回 `idle` 或在条内显示重试键 |
| 断线 / 服务端 `closed` | 结束通话：停采集、关播放、`media.realtime.close`（幂等）；保留已产生的转写归档；提示「通话已结束」（`realtimeCall.ended`）；可点重试新建会话 |
| 挂断 | 用户点挂断 / Esc / 切换会话 / 组件卸载 / readOnly 翻转 / Composer 卸载 / 连接断开（core 侧兜底）→ `closing`：停止上行 → `media.realtime.close` → 释放麦克风流与 AudioContext → `idle`；会话卸载时也调 close |
| 超时上限 | core 到 `MAX_CALL_MS`（默认 30 min，常量）主动 close，事件 `closed.reason='max_duration'`，渲染层显示「已达单次通话上限」 |
| 空闲策略（可选） | 双方都无音频 / 转写含无输入一定时长（如 120 s）自动挂断？**默认不做**（用户可能沉默思考）；只记在待拍板 |
| 双实例 | 像 `voiceMode.ownerConversationId` 一样记录 `ownerConversationId`（或 `sessionId` 只在归属 Composer 生效），主聊天与卡片对话并存时只有归属实例渲染通话条与处理事件 |
| 重连 | **不做自动重连**（实时会话上下文在服务端，断线即结束）；重试 = 新开会话 |

### 4.6 记账与 `loopType`

- `loopTypeSchema` 加 `'realtime_voice'`（`packages/shared/src/domain/types.ts`）；`usage-labels.ts` 的 `LOOP_KEYS` 加映射（`usage.loop.realtime_voice`），zh-CN「实时语音」/ en-US「Realtime voice」，`locales.test.ts` 同序校验。
- `openRealtimeSession` 开通时记一行（现有 `#recordUsage`，`loopType: 'realtime_voice'`，token 0、`costUsd: null`）。**用量秒数**：账本没有秒数列，本期不改表；`usage` 事件的 `seconds` 显示在通话条「已通话 mm:ss · 计费 x 秒」即可（若后续要按秒计费再扩列，零迁移 JSON 或新列另议）。
- 归档消息进入对话后，**不触发原对话模型的轮次**（不写 trigger / 不产生 run）；后续用户打字时主模型从消息历史里自然读到这些文字（带 `origin: 'realtime_voice'` 标注）。

## 5. 对话上下文与文字归档（推荐：纯实时 + 文字归档）

### 5.1 归档方式

- 新增消息 `origin` 值 `'realtime_voice'`（`textContentSchema.origin` 枚举加值，content 是 JSON 列，零迁移）；用户消息沿用 `senderType: 'user'`，Bot 消息 `senderType: 'bot'`，由 core 以 Bot 身份写入（与 orchestrator 写 Bot 回复同一条消息创建路径；不经过模型 loop）。
- 写入时机（**每轮一条，而不是整场一条**）：
  - 用户转写：`input-transcript` 按 `start_ms` 聚合为一段；当出现 `output-transcript` 首个 delta（模型开始回应）或 `user-speech-started` 新段 / 会话关闭时，把当前段定稿写入用户消息；
  - 模型转写：`output-transcript` 按 `start_ms` / 轮次聚合；当再次出现 `input-transcript` 新段或会话关闭（或静止 1.5 s 启发式）时定稿写入 Bot 消息；
  - 断线 / 强关时把两段未定稿文本也写入（避免说了话没留痕）。
- 消息内容：`{ text, origin: 'realtime_voice' }`；可选附 `callId` / `durationSeconds` 放进同 JSON 供 UI 识别（无迁移）。**音频不落附件**（保持 53 号「音频不落库」的取向；未来要保存录音另开「保存本次录音」）。
- 去重键：`(callId, turnIndex, role)`；避免事件重放 / 重连重复写。
- 写入后照常 `message.created` 推给渲染层，列表即时可见；实时通话条在同一 Composer 原位，消息列表仍可见可滚（与 53 号「列表常驻」一致）。
- 上下文语义：在 `renderMessageLine` / 系统提示词里，带 `origin: 'realtime_voice'` 的 Bot 消息可标注「（实时语音通话回复）」；**不要**与 53 号的 `<voice_conversation>`（`conversations.setVoiceMode`）混用——实时通话不设 `voiceMode`（那会让主模型在下次文字轮按「语音回复」规则说话）。

### 5.2 通话中的模型身份与指令

- `instructions` 由 **core** 组装：固定通话规则（中文口语化、简短、一次一句、不要 Markdown / 代码块 / 列表、不要尝试调工具）+ 可选 Bot 轻量人设（名字、简介 / 性格摘要；**不带**完整工具集 / 记忆 / Wiki / 任务能力）。v1 先注入轻量人设 + 规则；是否由渲染层覆盖 `instructions` 留参数口（`open` 的 `instructions` 可选）。
- 说明边界：实时语音模型**不是** Bot 的主模型，不执行任务、不读记忆、不调工具；要「让 Bot 干活」仍是文字对话。通话界面文案应点明吗？默认不另行提示（保持像打电话的直觉），由用户拍板是否加一条提示。

### 5.3 与现有拼装模式的关系

- 实时模型就绪时，原 53 号「语音对话」入口改为进入实时通话（见 §6.1）。
- 实时模型未配置 / 未就绪：入口行为三选一（§12 拍板）——推荐回退到现有 53 号拼装模式（若 `asr` + `tts` 就绪），再不具备才置 `realtime` 设置卡。
- 53 号的旧代码（`voice-mode.svelte.ts`、`VoiceModeBar.svelte`、`voice-send.ts`、`voice-announce.svelte.ts`、`speech-audio.svelte.ts`、`voice-barge-in.ts`）**保留不动**作为回退路径；语音消息（转写文本 + WAV 附件语义）、`voice_input` / `voice_reply` 记账、`conversations.setVoiceMode` 全部原样保留。

## 6. UI / 交互 / i18n

### 6.1 入口（输入坞右侧按钮组）

现状：`[语音对话 Speech 键] [空输入语音键 AudioLines / 录音胶囊] [发送键]`（有内容时语音键让位）。语音对话键行为取决于模型就绪情况：

| 条件 | 点击「语音对话」键 | 图标 / 文案 |
|---|---|---|
| `realtime` 就绪 | 进入**实时通话**（新） | 建议仍用 `Speech` 图标 + 文案「语音对话」（或换 `Phone` 图标并改「语音通话」，§12 拍板） |
| `realtime` 未配置 / 未就绪，`asr` + `tts` 就绪 | 进入现有 53 号拼装模式（回退） | 同键同文案（不新增入口，减少视觉噪音） |
| 都不就绪 | `chatSession.requestCapabilitySetup('realtime')`（推荐）；若只有 asr 就绪是否置 asr/tts 卡由拍板 | — |

- **语音输入键保留不动**：空输入时的 `AudioLines` 语音键（`composer-voice-start`）继续走 `startRecording → transcribeIntoComposer`，把转写文本填进输入框、用户自己发。这是一个独立的「打字」入口，与通话入口并排存在。通话中隐藏语音输入键与发送键（Composer 被通话条替换）。
- 入口可见性沿用 `voiceModeEntryVisible`（仅私聊非项目组、非 inject）；实时通话同样只支持私聊（群聊 / 项目组不做，§1.3）。Connect 真人对话 `composerButtons.voiceChat.visible=false`（预设关闭）不受影响。
- 通话中若有前台 run 在跑：入口禁用并提示「正在处理中」（`runActive`），避免两路声音打架。

### 6.2 通话条 `RealtimeCallBar.svelte`

在输入坞原位替换（与 `VoiceModeBar` 同层，不走 Portal，不与窗口拖拽带重叠）：

```
[Bot 头像] [ ⏺ 正在听 / 正在说… / 正在连接… + 波形 + 字幕(可选) ] [ 00:37 ] [ 静音键 ] [ 挂断键(红) ]
```

| 状态 | 状态区文案 / 视觉 | 按钮 |
|---|---|---|
| connecting | Loader + 「正在连接…」 | 挂断 |
| active · listening | 静音电平波形 + 「正在听…」；有实时电平驱动 | 静音（切换：静音时显示斜线 Mic、文案「已静音」）、挂断 |
| active · user-speaking | 实时电平波形增强 | 同上 |
| active · model-speaking | 播报波形 + 最近 `output-transcript` 增量字幕（条内单行截断，可选） | 同上（开口即打断） |
| error / 已断开 | 错误文案 + 「重试」「关闭」 | 关闭 / 重试 |

- 计时：`mm:ss`（通话时长，从 `active` 起算）；可选显示计费秒数（从 `usage` 事件）；上限剩 1 分钟时提示。
- 键位：Esc = 挂断（`escape-layers` inline 档，沿用语音模式约定）；静音键只停上行采集，不挂断。
- `data-testid`：`composer-voice-mode-entry`（沿用现有入口）、`realtime-call-bar`、`realtime-call-status`、`realtime-call-timer`、`realtime-call-mute`、`realtime-call-hangup`、`realtime-call-retry`。
- 状态机可测：`nextCallPhase` / 事件解释 / 转写聚合 / 归档去重为纯函数（`realtime-call.svelte.ts`），与 `voice-mode.svelte.ts` 同风格（零 DOM import）。

### 6.3 i18n

新增 `realtimeCall.*` 命名空间，zh-CN 与 en-US **同位置同序**（`locales.test.ts` 校验）：

- 入口 / 状态：`realtimeCall.entry`（语音对话）、`realtimeCall.connecting`（正在连接…）、`realtimeCall.listening`（正在听…）、`realtimeCall.userSpeaking`（正在听你说…）、`realtimeCall.modelSpeaking`（正在说…）、`realtimeCall.muted`（已静音）、`realtimeCall.mute`、`realtimeCall.unmute`、`realtimeCall.hangup`（挂断）、`realtimeCall.retry`（重试）
- 错误 / 结束：`realtimeCall.connectFailed`（通话连接失败）、`realtimeCall.ended`（通话已结束）、`realtimeCall.disconnected`（连接已断开）、`realtimeCall.noModel`（尚未配置实时语音模型）、`realtimeCall.maxDuration`（已达单次通话时长上限）
- 计时 / 计费：`realtimeCall.duration` / `realtimeCall.billedSeconds`
- 设置跳转：`realtimeCall.openSettings`
- 复用游标：`voiceMode.settings`（设置键 title）等已有 key 可复用；**不要**复用会与拼装模式语义冲突的 `voiceMode.*`（如「合成中」「播报中」）。

### 6.4 设置页

- 实时语音模型选择 / 测试：**已有**（`ModelConfigDetail.svelte` 的 `capabilityModels.realtime` 行 → `testSlot('realtime')` → `providers.test` → `testCapability('realtime')`）。设置文案现有 `settings.capabilityTitle.realtime` 等。
- 新增设置条目：**无必需**（`capability.realtime` 已在设置目录）。可选：`general.realtime-call-max-minutes`（1–120，默认 30）要不要做成设置项 → §12 拍板；v1 默认用常量。
- 语音输入 / 拼装模式设置：asr / tts 槽位不变。

## 7. 降级与失败路径

| 情况 | 处理 |
|---|---|
| 实时模型未配置（缺槽位或供应商无 Key） | 入口点击：`requestCapabilitySetup('realtime')` 置设置卡（`SetupRequiredCard` + `CapabilityModelSection` 已支持）；若有 asr+tts 可按拍板回退 53 模式；core 兜底 `CAPABILITY_NOT_CONFIGURED` |
| 百炼实例既没填 workspaceId、baseUrl 也仍是公共根 | 适配器 `dashscopeRealtimeUrl` 抛 `INVALID_INPUT` 并提示填写 workspaceId（或业务空间专属根）→ toast 显示原因 + 打开设置深链 |
| 鉴权失败 / key 无效 | `PROVIDER_AUTH_FAILED` → toast（`errorText`）+ 设置深链 |
| WebSocket 连不上 / ready 超 15 s | `PROVIDER_UNREACHABLE` / `TIMEOUT` → 「连接失败」+ 重试；不进入通话态 |
| 无麦克风权限 / 总闸关闭 / 设备被占 | 复用 `acquireRecording` 的传感器门：总闸关 → toast + 打开「设置 → 硬件」；TCC denied → toast + `sensors.openSettings('microphone')`；设备回退 → `composer.micFellBack` 提示 |
| 会话中断（网络 / 服务端关闭） | core 收口 + 推 `closed` → 渲染层结束通话、归档已得转写、显示「通话已结束」，可重试新建 |
| 页面 reload / 窗口销毁 | app-port 关闭 → core 按 `connectionId` 关闭会话；不会留下一直计费的 WebSocket |
| 已有通话进行中 | 同一连接再点入口直接拒绝（`INVALID_INPUT`），入口此时应禁用 |
| 多窗口 | 事件定向推送到持有会话的连接；其它窗口收不到 / 忽略 |
| 未开 Web（远端） | 入口仅在桌面端显示（`window.kepcup.isWeb` 判断或 `endpointSupports` 类似门控）；RPC 不开放远端前，远端调用被 team 策略拒绝 |
| 新厂商接入 | 在 `vendors.ts` 声明 `VENDOR_DESCRIPTORS[vendor].realtime`（wsPath / auth / inputAudio / outputAudio / requiresWorkspaceDomain?）并开放 `realtime` 能力；适配器实现 `openRealtime`：写一份 `RealtimeProtocol` 描述交给 `createRealtimeSession`（会话生命周期零重复）；插件条目路径同样可用（引擎凭据字段可声明 workspaceId / region 等） |

## 8. 扩展点

- **新厂商**：`VENDOR_DESCRIPTORS[vendor].realtime` 声明协议参数（端点路径、鉴权方式、标准上下行音频格式、是否需要专属域名）+ `capabilities` 含 `realtime`；适配器实现 `openRealtime(ctx, model, params)`，按本仓库 `dashscope-realtime.ts` 的样式写一份 `RealtimeProtocol`（建连 / 会话帧 / 上下行帧 / 事件映射）并调 `createRealtimeSession`，统一产出 `RealtimeSessionEvent`；驱动负责 ready、关闭握手、错误归类与采样率标注。
- **插件条目**：已支持——`MediaService.openRealtimeSession` 与其它媒体能力同走 `#resolve`（Bot 绑定条目 → 全局槽位）；引擎能力矩阵含 `realtime`（`MEDIA_ENGINES['dashscope'].capabilities` 继承 `VENDOR_DESCRIPTORS`）。
- **远程 / 手机端**：RPC 与事件协议是传输无关的（MessagePort / WSS 共用 `RpcClient`）；需要：`APP_METHODS` 在 team-server 策略表归类、渲染层移动端麦克风 / AudioWorklet 授权路径（D96 浏览器）与 `endpointSupports` 门控；本期不做。
- **语音输入 / 语音消息**：`asr` / `tts` 槽位与 26 / 53 号链路不动；将来若想在实时通话里「只转写不发声」（`modalities:['text']`）已由 `RealtimeSessionParams.modalities` 预留，可作为「实时听写」玩法扩展。

## 9. 分阶段实施计划

> 遵循仓库约定：定向单测先跑、最后验证 typecheck；每步可独立提交。

### P0 真机验证实时语音（不落产品代码）

- 用设置页「实时语音模型」槽位填真实百炼 Key，并在供应商实例中填业务空间 ID（`workspaceId`，或手填业务空间 baseUrl），点「测试」→ 现有 `testCapability('realtime')` 探针建连 → 验证 `qwen-audio-4-live` 通道可用。
- 如需更细验证（事件名 / 采样率 / 打断 / usage 秒数），用一次性脚本（不进仓库）按适配器同款协议实测，记录：`input_transcript` / `output_transcript` / `output_audio` 事件结构与真实采样率、是否有「用户开口」事件、`session.closed` 的 `reason`、`usage.updated` 频率与字段、最大单次时长限制、认证失败形态。
- **验收**：产出实测记录（追加到本文或 16 号文档）；若与适配器假设不一致（事件名 / 24 kHz / 默认音色要求），先修 `dashscope.ts` 与 `media-adapters.test.ts`。
- **注意**：目前无真实 Key，此步阻塞 P1 之后的真机验收，但不阻塞 P1–P3 开发（用假 `RealtimeSession` / 假 WebSocket 单测）。

### P1 core：会话宿主 + RPC + 事件 + 记账

- 改动：`packages/core/src/media/realtime-call.ts`（新）、`packages/core/src/start.ts` / `create-core.ts`（装配）、`packages/core/src/process-entry.ts`（端口关闭清理）、`packages/core/src/rpc/bindings.ts`（4 个 `media.realtime.*` 方法）、`packages/shared/src/rpc/methods.ts`（schema + `APP_METHODS`）、`packages/shared/src/rpc/events.ts`（2 个事件）、`packages/shared/src/domain/types.ts`（`loopTypeSchema` 加 `realtime_voice`）、`apps/desktop/.../usage/usage-labels.ts` + 中英文案、`app-port-registry.ts`（按连接定向推送，若采用）。
- 契约小扩展：`RealtimeSessionEvent` 加 `sampleRateHz?`（`output-audio`）与 `user-speech-started`；`dashscope.ts` 填充；`media-adapters.test.ts` 增补。
- **验收**：`open` 成功后假会话事件流经核心转发为 `media.realtime.event` / `media.realtime.audio`；`appendAudio` 透传到 `sendAudio`；`close` 幂等且清理注册表；连接关闭自动 close；并发打开被拒；跨连接冒用 `sessionId` 被拒；`loopType` / 记账行写入。
- **定向测试**：`packages/core/test/unit/media-realtime-call.test.ts`（新，假 `RealtimeSession` 注入）；增补 `media-service.test.ts`、`media-adapters.test.ts`；shared 契约测试（`pnpm --filter @kepcup/shared build` 后）。

### P2 渲染层：采集 / 播放 worklet + 通话状态机 + 基础通话条

- 改动：`apps/desktop/src/renderer/src/lib/features/realtime-voice/`（`realtime-capture-worklet.js`、`realtime-playback-worklet.js`、`realtime-call.svelte.ts`、`realtime-audio.ts`（PCM 编解码 / 分帧纯函数））、`Composer.svelte`（入口分流：realtime 就绪 → 新通话；否则旧 53 模式；通话态渲染 `RealtimeCallBar`）、`RealtimeCallBar.svelte`（新）、i18n（`realtimeCall.*` zh-CN / en-US 同序）。
- 范围：连接 / 挂断 / 静音 / 状态文案 / 计时 / 波形 / Esc 挂断 / 切会话与卸载收口 / 归属门禁（双 Composer）。
- **验收**（手动 + 假会话或真模型）：点入口 → 通话条出现 → 状态 connecting → active；说话有波形；挂断释放麦克风与 AudioContext；卸载 / 切会话自动挂断；未配置 → 设置卡；无权限 → toast + 深链；`languages` 测试通过。
- **定向测试**：`realtime-call.svelte.test.ts`（状态机 / 事件解释 / 超时 / 归属）、`realtime-audio.test.ts`（PCM16 帧切分 / base64 / 重采样）、`composer` 接线字符串测试（新 testid / 入口分流）；`locales.test.ts`。

### P3 归档：转写写回对话

- 改动：core 侧转写聚合与消息写入（`realtime-call.ts` 内 `CallTranscriptAccumulator`；`domain/messages.ts` / bindings 的写入路径；`textContentSchema.origin` 加 `'realtime_voice'`）；渲染层监听 `message.created` 自动显示（既有）；消息渲染可选标注（如「实时语音」小标，可后补）。
- **验收**：一轮问答后用户消息与 Bot 消息出现在列表（`origin: 'realtime_voice'`）；不触发原对话模型轮次（无新 run、无 `<voice_conversation>` 注入）；断线 / 挂断时未定稿转写也落库；去重键防重复；后续文字轮主模型能看到这些消息。
- **定向测试**：转写聚合纯函数（delta 拼接、按 `start_ms` 分段、静默 / 关闭收尾、去重）；core 集成（假会话发事件 → 断言消息写入且无 run 产生）；`messages` origin 契约测试。

### P4 体验完善与真机验收

- 打断：接入 `user-speech-started` 清空播放缓冲 + 本地 AEC 电平兜底；全双工回声真机调参（AEC、阈值、抖动缓冲）。
- 通话条完善：字幕（实时 `output-transcript` 增量）、计费秒数、静音状态、达到上限提示、错误态重试。
- 入口策略落地（按 §12 拍板结果）：回退 53 模式 / 图标与文案 / 是否加时长设置项。
- **验收清单（真机）**：连接延迟、首字出声延迟、全双工插话是否自打断、外放 vs 耳机、通话中断网与重连、挂断后麦克风指示灯熄灭、长通话上限、切换会话 / 锁屏休眠、`usage` 秒数与百炼控制台一致。

## 10. 风险与待真机验证

1. **真实协议未验证**（最高）：`qwen-audio-4-live` 从未用真实 Key 调过；事件名（`session.input_transcript.delta` 等）、下行采样率 24 kHz、默认音色 `zhixia`、`session.update` 字段要求、是否支持服务端打断事件，全部来自文档而非实测。P0 先行验证；适配器是对接点，改动集中。
2. **回声 / 自打断**：常开麦克风 + 外放时 AEC 表现依赖系统与硬件；可能把模型自己的声音当用户开口清空播放缓冲。缓解：本地打断阈值调高 / 延后武装（复用 53 号 500 ms 延迟思路）/ 按住说话降级；需多设备真机校准。
3. **延迟与抖动**：音频经 渲染层 → MessagePort（base64）→ core → WebSocket → 云端 双向往返；上下行都多一次本机一跳。若实测响应迟钝，优先：下行事件在 core 侧合并（20–40 ms）、上行帧 40 ms、播放抖动缓冲调大。
4. **费用与失控**：实时语音模型按秒计费；忘挂断 / 断线残留会持续计费。缓解：单次上限 `MAX_CALL_MS`（默认 30 min）、连接断开 core 自动关闭、通话条计时 / 计费可见。
5. **模型能力边界**：实时模型不是 Bot 主模型，没有工具 / 记忆 / Wiki / 知识库 / 任务能力；人设只能以 `instructions` 轻量注入。用户预期管理（是否在界面提示）需拍板。
6. **事件广播与隐私**：`AppPortRegistry.pushEvent` 广播到所有窗口；实时音频 / 转写必须先做按连接定向（或严格忽略非本会话 sessionId），避免其它窗口 / 配对客户端收到音频。
7. **主进程 TCC 授权与多窗口**：`sensors.open` 允许打开多个麦克风流（现有 barge-in 也开第二路）；通话中其它功能的「唤醒监听」不要同时开。通话态应把旧 53 号播报 / barge-in 全部关掉（进入实时通话时 `speechAudio.stop()` 清空）。
8. **转写与消息语义**：实时模型的转写 delta 可能分片、带 `start_ms` 重复 / 乱序；聚合与断句规则需真机数据校准；不确定时宁可多写一条带时间戳的消息也不要丢内容。
9. **远端 / 团队同步**：新增 `APP_METHODS` 方法在 team-server 私有仓的方法策略表要同步分类，否则那里的编译期穷举会失败（独立仓，另提）。

## 11. 需要用户拍板的点

| # | 问题 | 选项 | 推荐默认 |
|---|---|---|---|
| Q1 | 输入坞入口怎么分？ | A. 一个「语音对话」键自适应：`realtime` 就绪进实时通话，否则回退 53 拼装模式；B. 两个键并存（实时通话 + 拼装语音对话）；C. 只保留实时，删掉 53 拼装模式 | **A**（入口不增杂；53 代码与 `asr`/`tts` 仍服务语音输入卡） |
| Q2 | 53 号拼装式语音对话还留吗？ | A. 留作回退（未配置实时模型时）；B. 现在就用实时替换，53 入口移除（代码保留不接线）；C. 彻底删除 53 相关代码 | **A** |
| Q3 | 通话文字是否写回对话列表？ | A. 写回：用户 / Bot 各一条消息，`origin: 'realtime_voice'`，不落音频；B. 不落库，只在通话条显示字幕，通话结束即消失 | **A**（延续「全程文字留痕」取向） |
| Q4 | 模型方案 | A. 实时模型自己听和说（纯实时）；B. 混合：实时只听说、回复交原对话模型 | **A** |
| Q5 | 通话中要不要注入 Bot 人设？ | A. 注入轻量人设（名字 / 简介 / 性格摘要）+ 固定通话规则；B. 只注入通话规则，不带人设 | **A** |
| Q6 | 输入坞入口图标 / 文案 | A. 沿用 `Speech` 图标 +「语音对话」；B. 换 `Phone` 图标 +「语音通话」 | **A**（最小改动；若用户觉得与语音输入易混可选 B） |
| Q7 | 挂断后要不要用原对话模型自动总结通话？ | A. 不自动总结（用户随后可打字续聊，主模型能读到归档）；B. 自动生成一条总结消息 | **A** |
| Q8 | 单次通话时长上限 | A. 常量 30 分钟；B. 做成设置项（`general.realtime-call-max-minutes`）；C. 不设上限 | **A** |
| Q9 | 打断方式 | A. 全双工（服务端判定 + 本地 AEC 兜底）；B. 按住说话（半双工，稳但不像打电话） | **A**（真机 AEC 不行时按 §4.4 降级） |
| Q10 | 通话中遇到活跃 run | A. 入口禁用并提示「正在处理中」；B. 允许进入，后台 run 继续 | **A** |
| Q11 | 通话中语音输入的键要不要保留可见？ | A. 通话条替换输入坞，语音输入键隐藏（挂断后回来）；B. 通话中同时保留 | **A** |

## 12. 本次核对的代码锚点（供实施时定位）

- 能力模型：`packages/shared/src/domain/model-io.ts`（`EXCLUSIVE_MODEL_OUTPUTS`、`realtime` 输出）、`packages/shared/src/domain/vendors.ts`（dashscope `realtime: ['qwen-audio-4-live']`）、`packages/shared/src/domain/types.ts`（`capabilityModels`、`setupRequirementSchema`、`loopTypeSchema`）、`packages/shared/src/settings-catalog/items.ts`（`capability.realtime`）。
- 媒体层：`packages/core/src/media/types.ts`（`RealtimeSession` / `RealtimeSessionParams` / `RealtimeSessionEvent` / `VendorAdapter.openRealtime`）、`packages/core/src/media/service.ts`（`MediaService.openRealtimeSession` / `testCapability` 的 `realtime` 分支 / `#recordUsage` / `MediaUsageContext`）、`packages/core/src/media/adapters/dashscope.ts`（`openRealtime`）、`packages/core/src/media/adapters/dashscope-realtime.ts`（`createDashscopeRealtimeProtocol` / `dashscopeRealtimeUrl` / `isRealtimeLiveModel` / `interpretDashscopeRealtimeFrame` / `parseRealtimeUsage`）、`packages/core/src/media/realtime.ts`（`createRealtimeSession` / `buildRealtimeConnect` / `realtimeErrorFromEvent`）。
- RPC / 事件：`packages/shared/src/rpc/methods.ts`（`APP_METHODS`、`providersTestInputSchema`、`mediaSynthesizeSpeechInputSchema` / `mediaTranscribeSpeechInputSchema`）、`packages/shared/src/rpc/events.ts`（`rpcEventSchemas`、`RPC_EVENT_NAMES`）、`packages/core/src/rpc/server.ts`（`pushEvent`）、`packages/core/src/app-port-registry.ts`、`packages/core/src/process-entry.ts`（app-port close 清理）、`packages/core/src/rpc/connection-scope.ts`、`packages/core/src/rpc/bindings.ts`（`media.synthesizeSpeech` / `media.transcribeSpeech` 的 loopType 与 `conversations.setVoiceMode`）、`apps/desktop/src/renderer/src/lib/rpc/client.svelte.ts`（`core.call` / `core.onEvent`）。
- 渲染层现状：`apps/desktop/src/renderer/src/lib/features/chats/Composer.svelte`（`acquireRecording` / `startRecording` / `finishRecording` / `transcribeIntoComposer` / `enterVoiceMode` / `startVoiceModeRecording` / `stopVoiceModeRecording` / `exitVoiceMode` / `syncCoreVoiceMode` / `openBargeInSession` / `speechAudioDeps` / `announceDeps`；testid `composer-voice-start` / `composer-voice-mode-entry` / `composer-recording`）、`voice-mode.svelte.ts`（`VoiceUiPhase`、`feedEndpointLevel`、`createAutoSendCountdown`、`announceEntryFor`、`collectAnnounceEntries`、`createAnnounceQueue`、`SPEECH_LEVEL_THRESHOLD` 等常量）、`voice-send.ts`（`sendVoiceRecording`）、`voice-recorder.ts`（`startVoiceRecording` / `MAX_RECORDING_MS` / `MIN_RECORDING_MS` / `SAMPLE_RATE` / `levelToHeight`）、`voice-barge-in.ts`（`createBargeInMonitor` / `BARGE_IN_ARM_DELAY_MS` / `BARGE_IN_SUSTAIN_MS`）、`speech-audio.svelte.ts`（`speechAudio`）、`VoiceModeBar.svelte`、`voice-capture-worklet.js`。
- 传感器 / 权限：`apps/desktop/src/renderer/src/lib/sensors/hub.ts`（`SensorHub`）、`microphone.ts`（`MICROPHONE_CONSTRAINTS`）、`sensors.svelte.ts`（`sensors`：`open` / `ensureAccess` / `refresh` / `openSettings`）。
- 设置 / i18n：`apps/desktop/src/renderer/src/lib/features/settings/ModelConfigDetail.svelte`（`testSlot`）、`capability-keys.ts`、`lib/stores/settings.svelte.ts`（`isCapabilityReady` / `test`）、`lib/i18n/locales/zh-CN.ts` / `en-US.ts`（`voiceMode.*`、`composer.voice*`、`settings.capability*.realtime`、`usage.loop.*`）、`usage/usage-labels.ts`。
- 单测锚点：`packages/core/test/unit/media-adapters.test.ts`（`openRealtime` 用例）、`packages/core/test/unit/media-service.test.ts`（realtime 槽位）；渲染层 `voice-mode.svelte.test.ts` / `voice-announce.svelte.test.ts` / `voice-barge-in.svelte.test.ts` / `voice-send.test.ts` / `voice-recorder.test.ts` / `speech-audio.svelte.test.ts` / `locales.test.ts`。
- 相关文档：`docs/design/16-capability-models.md` §实时语音、`26-voice-input.md`、`53-voice-conversation.md`、`31-sensors.md`。
