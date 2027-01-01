import type { CoreLogger } from '../infra/logger.js';
import type { PluginRuntimeProgressPayload, RealtimeAudioFormat, VendorId } from '@kepcup/shared';
export type { RealtimeAudioFormat };

/**
 * 厂商媒体适配器的厂商无关契约。每个国内厂商实现一份（adapters/），
 * 网关（service.ts）按模型引用解析出厂商后路由；未实现的能力直接
 * 不挂方法——网关给出带厂商名的 NOT_IMPLEMENTED 提示。
 *
 * 请求 / 响应里图片一律用 URL 或 data URI 字符串，音频用 base64。
 */

export interface VendorCallContext {
  /** 适配器路由键：内置厂商 id，或自定义供应商实例的 'custom'。 */
  vendor: VendorId | 'custom';
  /** OpenAI 兼容根（实例 baseUrl 或厂商默认，无尾斜杠）。 */
  baseUrl: string;
  apiKey: string;
  logger: CoreLogger;
  fetchImpl?: typeof fetch;
  /** 测试注入 WebSocket 构造器（缺省用运行时全局 WebSocket，Node 22+ 内置）。 */
  webSocketImpl?: RealtimeWebSocketCtor;
  /**
   * D124 插件条目级参数覆盖（`CapabilityModelEntry.params`，60 号 §7）：只走
   * 既有全局槽位路径的调用不携带（行为零变化）。`params` 白名单消费原则：
   * 引擎逐键读取自己认识的键，未知键忽略并 warn——**绝不整包透传给厂商 HTTP
   * 层**（社区插件的风险上限 = 诱导调用已注册引擎 + 参数注入，见 60 §7）。
   * 现有三适配器不读取本字段（通道留给后续新增引擎）。
   */
  entryParams?: Record<string, unknown>;
  /**
   * D125 托管适配器（执行型插件）：条目与插件定位。仅 `source: 'plugin'` 的条目
   * 路径携带；全局槽位与内置引擎路径不填（行为零变化）。
   */
  entryRef?: { pluginId: string; entryId: string };
  /** D125：插件实例 id（宿主据此注入该实例的敏感凭据）。仅托管路径携带。 */
  instanceId?: string;
  /** D125：调用方语言（进 invoke.context.locale）。仅托管路径携带。 */
  locale?: string;
  /**
   * D125 P3：run 取消信号（用户取消任务 / 工具超时）。仅托管适配器消费（转发
   * `cancel` 帧，DEV-118）；内置适配器不读取，数据型路径行为零变化。
   */
  signal?: AbortSignal;
  /**
   * D125 P3：插件阶段进度（`host.progress` 帧，宿主已限速）→ 工具 `ctx.progress`
   * （对话内状态行 D55 / 任务详情页 D93）。仅托管路径携带。
   */
  onProgress?: (payload: PluginRuntimeProgressPayload) => void;
  /**
   * D125：仅条目级「未保存先测」（`plugins.testCapabilityEntry` 的 keyOverride）携带。
   * 键 = 实例敏感字段名，值 = 用户表单里尚未保存的输入；宿主在注入实例 secrets 后
   * 用这些值覆盖同名键（其余凭据仍取已存值）。真实调用路径不填。
   */
  credentialOverrides?: Readonly<Record<string, string>>;
}

/**
 * D125 P3：工具 → 媒体调用的取消 / 进度联动（工具 facade 的第 4 个参数）。
 * 数据型路径（全局槽位 / 内置引擎）不消费，行为与从前逐字节一致。
 */
export interface MediaCallControls {
  signal?: AbortSignal;
  onProgress?: (payload: PluginRuntimeProgressPayload) => void;
  /**
   * D125 补丁：本次解析命中的执行体来源。执行型插件条目回调
   * `{ pluginId }`（工具据此把产物默认落到该插件的数据目录）；数据型条目 /
   * 全局槽位不回调 `pluginId`（`{}`）。`#resolve` 解析完成后调用一次。
   * 回调抛错会被记录并忽略，不影响媒体调用。
   */
  onResolved?: (origin: { pluginId?: string }) => void;
}

export interface ImageGenerationParams {
  prompt: string;
  /** 参考图（URL / data URI）：提供即编辑或图生图。 */
  images?: string[];
  n?: number;
  /** "宽x高"，如 1024x1024。 */
  size?: string;
  negativePrompt?: string;
  seed?: number;
}

export interface GeneratedImage {
  url?: string;
  b64?: string;
  mimeType?: string;
}

export interface ImageGenerationResult {
  images: GeneratedImage[];
}

export interface SpeechParams {
  text: string;
  voice?: string;
  format?: 'mp3' | 'wav' | 'opus';
  speed?: number;
}

export interface SpeechResult {
  audioBase64: string;
  mimeType: string;
}

/**
 * SpeechParams.format → 标准 MIME（mp3 的标准 MIME 是 audio/mpeg，
 * opus 载体是 ogg）。各适配器返回 SpeechResult 时统一取用。
 */
const SPEECH_MIME: Record<NonNullable<SpeechParams['format']>, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  opus: 'audio/ogg',
};

export function speechMimeType(format: SpeechParams['format']): string {
  return SPEECH_MIME[format ?? 'mp3'];
}

export interface TranscriptionParams {
  audioBase64: string;
  audioMime: string;
  language?: string;
}

export interface TranscriptionResult {
  text: string;
}

/**
 * 实时语音（双向流式）统一会话契约（docs/design/16-capability-models.md）：
 * 应用内部只面对这一套「开场 → 上行 PCM 音频 / 文本 → 下行标准化事件 → 关闭」，
 * 各家 WebSocket 协议差异（事件名、字段名、base64 / 分片约定）在适配器内消化。
 */

/** 一个实时语音会话的标准上行 / 下行音频格式（调用方据此采集与播放，不写死厂商采样率）。 */
export interface RealtimeSessionFormat {
  input: RealtimeAudioFormat;
  output: RealtimeAudioFormat;
}

/** 实时语音会话参数（厂商无关；未填走适配器默认）。 */
export interface RealtimeSessionParams {
  /** 前台会话指令（system prompt）。 */
  instructions?: string;
  /** 音色 ID（厂商各自音色；未填走适配器默认）。 */
  voice?: string;
  /** 输出模态，默认 ['text', 'audio']。 */
  modalities?: Array<'text' | 'audio'>;
}

export interface RealtimeUsage {
  seconds: number;
  activeSeconds?: number;
  pausedSeconds?: number;
}

/** 标准化服务端事件。 */
export type RealtimeSessionEvent =
  | { type: 'input-transcript'; delta: string; startMs?: number; endMs?: number }
  | { type: 'output-transcript'; delta: string; startMs?: number; endMs?: number }
  | {
      type: 'output-audio';
      audioBase64: string;
      /** 下行 PCM 采样率（Hz）；适配器按厂商协议填写（百炼 24000），缺省按 24000 理解。 */
      sampleRateHz?: number;
      startMs?: number;
      endMs?: number;
    }
  | { type: 'usage'; usage: RealtimeUsage }
  | { type: 'error'; code?: string; message: string; recoverable: boolean }
  | { type: 'closed'; reason?: string; usage?: RealtimeUsage }
  | { type: 'other'; eventType: string; raw: Record<string, unknown> };

/** 实时语音会话对象：连接建立即返回，ready 在服务端确认会话配置后 resolve。 */
export interface RealtimeSession {
  /** 本会话的标准上行 / 下行音频格式（适配器声明，供采集 / 播放侧协商）。 */
  readonly audioFormat: RealtimeSessionFormat;
  /** 会话就绪（session.updated / 等价确认）；失败时 reject AppError。 */
  readonly ready: Promise<void>;
  /** 上行音频：PCM16LE 单声道 Base64（采样率见 audioFormat.input，百炼 16 kHz）。 */
  sendAudio(pcmBase64: string): void;
  /** 发送一条用户文本（作为 user message 注入会话）。 */
  sendText(text: string): void;
  /**
   * 服务端事件流（按到达顺序；收到 closed 或连接断开后结束）。
   * 推荐单消费者（多迭代器共享同一队列）；迭代器提前 `return()`（for await … break）
   * 会丢弃未消费事件、结束流并断开底层连接。
   */
  events(): AsyncIterable<RealtimeSessionEvent>;
  /**
   * 请求结束会话并等待关闭确认（超时后强制断开连接）。
   * 流已结束后（closed / 迭代器 return）调用直接断开底层连接并立即 resolve。
   */
  close(): Promise<void>;
}

/** 测试 / Node 共用的最小 WebSocket 结构子集（含自定义鉴权头）。 */
export interface RealtimeWebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: 'close',
    listener: (event: { code?: number; reason?: string }) => void,
  ): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
}

export type RealtimeWebSocketCtor = new (
  url: string,
  options?: { headers?: Record<string, string> },
) => RealtimeWebSocketLike;

export interface VideoGenerationParams {
  prompt: string;
  /** 首帧参考图（图生视频）。 */
  images?: string[];
  resolution?: string;
  ratio?: string;
  size?: string;
  duration?: number;
}

export type VideoTaskPhase = 'queued' | 'running' | 'succeeded' | 'failed';

export interface VideoTaskStatus {
  status: VideoTaskPhase;
  videoUrl?: string;
  error?: string;
}

export interface VideoGenerationHandle {
  taskId: string;
}

/** 重排输入：query + 候选文档；结果按相关性降序，index 为输入下标。 */
export interface RerankParams {
  query: string;
  documents: string[];
  /** 只返回前 N 条；缺省全部返回。 */
  topN?: number;
}

/** 重排消耗的 token（厂商响应 usage；重排无生成输出，两者通常相等）。 */
export interface RerankUsage {
  inputTokens?: number;
  totalTokens?: number;
}

export interface RerankResult {
  results: Array<{ index: number; score: number }>;
  /** 厂商上报的 usage；未上报时省略（记账仍按 0 token 一行）。 */
  usage?: RerankUsage;
}

/** 图片理解（视觉问答）：images 为 URL / data URI。 */
export interface UnderstandImageParams {
  images: string[];
  prompt: string;
}

export interface VendorAdapter {
  /** 文本向量（memory 检索与 embedding 能力探测共用）。 */
  embed(ctx: VendorCallContext, model: string, texts: string[]): Promise<number[][]>;
  /** 相关性重排（memory 检索精排用）。 */
  rerank?(ctx: VendorCallContext, model: string, params: RerankParams): Promise<RerankResult>;
  /** 图片理解（多模态视觉问答）。 */
  understandImage?(
    ctx: VendorCallContext,
    model: string,
    params: UnderstandImageParams,
  ): Promise<{ text: string }>;
  /** 文生图 / 图片编辑（编辑 = 带 images 参考图的同一端点）。 */
  generateImage?(
    ctx: VendorCallContext,
    model: string,
    params: ImageGenerationParams,
  ): Promise<ImageGenerationResult>;
  /** 语音合成（TTS）。 */
  synthesizeSpeech?(
    ctx: VendorCallContext,
    model: string,
    params: SpeechParams,
  ): Promise<SpeechResult>;
  /**
   * 实时语音（双向流式）：建立会话，返回统一事件流的会话对象。
   * 实现内部处理各家 WebSocket 协议（端点 / 鉴权 / 事件名 / 音频编码）。
   */
  openRealtime?(
    ctx: VendorCallContext,
    model: string,
    params: RealtimeSessionParams,
  ): Promise<RealtimeSession>;
  /** 语音识别（ASR）。 */
  transcribeSpeech?(
    ctx: VendorCallContext,
    model: string,
    params: TranscriptionParams,
  ): Promise<TranscriptionResult>;
  /** 视频生成为异步任务：提交返回 taskId，状态用 videoStatus 轮询。 */
  submitVideo?(
    ctx: VendorCallContext,
    model: string,
    params: VideoGenerationParams,
  ): Promise<VideoGenerationHandle>;
  videoStatus?(ctx: VendorCallContext, taskId: string): Promise<VideoTaskStatus>;
  /** 尽力取消任务（连通性测试提交后立即取消，避免无谓计费）。 */
  cancelVideo?(ctx: VendorCallContext, taskId: string): Promise<void>;
}
