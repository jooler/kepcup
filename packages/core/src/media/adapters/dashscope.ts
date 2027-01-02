import { AppError, VENDOR_DESCRIPTORS } from '@kepcup/shared';
import { fetchBinaryBase64, trimTrailingSlash, vendorFetch } from '../http.js';
import { openAICompatibleEmbed } from '../embeddings.js';
import { parseRerankResults, parseRerankUsage } from '../rerank.js';
import { openAICompatibleUnderstandImage } from '../vision.js';
import { speechMimeType } from '../types.js';
import { createRealtimeSession } from '../realtime.js';
import type {
  RerankParams,
  RerankResult,
  RealtimeSession,
  RealtimeSessionParams,
  SpeechParams,
  SpeechResult,
  TranscriptionParams,
  TranscriptionResult,
  UnderstandImageParams,
  VendorAdapter,
  VendorCallContext,
} from '../types.js';
import { createDashscopeRealtimeProtocol } from './dashscope-realtime.js';

/**
 * 阿里云百炼（DashScope）。对话走 OpenAI 兼容根（…/compatible-mode/v1，
 * 由 pi 注册表处理）；本适配器负责其余能力：
 * - 向量：text-embedding-v3/v4 走兼容根 /embeddings；早期 v1/v2 与
 *   多模态向量（tongyi-embedding-vision / multimodal-embedding 系列）
 *   兼容模式不支持，分别走 `{apiRoot}/api/v1/services/embeddings/`
 *   下的 text-embedding 与 multimodal-embedding 原生端点
 * - 重排：`{apiRoot}/api/v1/services/rerank/text-rerank/text-rerank`
 *   （gte-rerank-v2 / qwen3.7-text-rerank；qwen3-rerank 的独立兼容端点不适配）
 * - 图片理解：兼容根 chat/completions + image_url 内容块（vision.ts）
 * - 语音合成（TTS）：按模型族分协议（resolveTtsRoute）——
 *   qwen-audio-4-tts / qwen4-tts → SpeechSynthesizer，参数在 input 下（text/voice/format/rate）；
 *   qwen-audio-3.x-tts-* 音频生成系 → SpeechSynthesizer，input.text_prompt（无音色）；
 *   qwen3-tts / qwen-tts → multimodal-generation，parameters.voice（Qwen 音色）；
 *   cosyvoice → SpeechSynthesizer，parameters.voice（代际音色）。
 * - 语音识别（ASR）：按模型族分协议（resolveAsrRoute）——
 *   qwen-audio-*-asr / qwen4-asr → 原生 multimodal-generation（input.messages +
 *   input_audio 内容块，parameters.format 必填）；
 *   qwen3-asr-flash → 兼容根 chat/completions + input_audio。
 * - 实时语音（realtime）：qwen-audio-4-live / qwen-audio-3.1-live 走
 *   `wss://{host}/api-ws/v1/live?model={model}`（需业务空间专属域名），协议差异在
 *   dashscope-realtime.ts 描述，会话生命周期（事件标准化 / ready / 关闭握手 / 错误
 *   归类）走通用实时语音中间层 media/realtime.ts。
 *
 * DEV-133：图片生成 / 编辑与视频生成的内置实现已移除（generateImage /
 * submitVideo / videoStatus / cancelVideo）——图像 / 视频生成统一由能力
 * 模型插件条目提供（dashscope-t2i 插件即首个试点）；qwen-image / wan 系列
 * 的原生端点实现随插件走，本适配器不再承载。
 */

const COMPAT_SUFFIX = '/compatible-mode/v1';

/** 原生 API 根：兼容根去掉 /compatible-mode/v1；覆盖了非默认根时回退厂商默认。 */
function apiRoot(baseUrl: string): string {
  if (baseUrl.endsWith(COMPAT_SUFFIX)) return baseUrl.slice(0, -COMPAT_SUFFIX.length);
  return VENDOR_DESCRIPTORS.dashscope.apiRoot;
}

/**
 * DashScope 原生向量端点按模型家族选择：多模态向量（contents 传参）与
 * 早期文本向量（texts 传参）只有原生接口；批量上限分别为 10 / 25。
 */
function nativeEmbeddingRoute(model: string): {
  path: string;
  body: (batch: string[]) => Record<string, unknown>;
  batchSize: number;
} | null {
  if (/vision|multimodal/i.test(model)) {
    return {
      path: 'multimodal-embedding/multimodal-embedding',
      body: (batch) => ({ input: { contents: batch.map((text) => ({ text })) } }),
      batchSize: 10,
    };
  }
  if (/^text-embedding-v[12](-|$)/.test(model)) {
    return {
      path: 'text-embedding/text-embedding',
      body: (batch) => ({ input: { texts: batch } }),
      batchSize: 25,
    };
  }
  return null;
}

async function dashscopeNativeEmbed(
  ctx: VendorCallContext,
  model: string,
  texts: string[],
  route: { path: string; body: (batch: string[]) => Record<string, unknown>; batchSize: number },
): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += route.batchSize) {
    const response = await vendorFetch(
      `${trimTrailingSlash(apiRoot(ctx.baseUrl))}/api/v1/services/embeddings/${route.path}`,
      ctx.apiKey,
      { json: { model, ...route.body(texts.slice(i, i + route.batchSize)) }, timeoutMs: 60_000 },
      ctx.fetchImpl,
    );
    const data = response.json() as {
      output?: { embeddings?: Array<{ index?: number; embedding?: number[] }> };
    };
    const rows = (data.output?.embeddings ?? []).filter(
      (row): row is { index?: number; embedding: number[] } => Array.isArray(row.embedding),
    );
    rows.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    vectors.push(...rows.map((row) => row.embedding));
  }
  return vectors;
}

/**
 * 预置音色按模型代际带版本后缀（v2 → `_v2`，v3 系 → `_v3`）；
 * 未识别的模型沿用无后缀名（cosyvoice-v1 形态）。
 */
function defaultVoice(model: string): string {
  if (/v3/.test(model)) return 'longxiaochun_v3';
  if (/v2/.test(model)) return 'longxiaochun_v2';
  return 'longxiaochun';
}

/**
 * qwen3-tts / qwen-tts 系列（音色驱动的语音生成）：挂在 multimodal-
 * generation 端点（与图片生成同端点），voice 用 Qwen 音色（Cherry 等）。
 */
function isQwenTts(model: string): boolean {
  return /^qwen[\w.-]*tts/i.test(model);
}

/**
 * qwen-audio-4-tts 系列（及别名 qwen4-tts）：SpeechSynthesizer + 参数在 input 下
 * （input.text / input.voice / input.format / input.rate），区别于 3.x 音频生成系
 * 的 text_prompt 与 qwen3-tts 的 multimodal-generation。
 */
function isQwenAudio4Tts(model: string): boolean {
  return /^qwen-audio-4[\w.-]*tts/i.test(model) || /^qwen4-tts/i.test(model);
}

/**
 * qwen-audio-*-asr 系列（及别名 qwen4-asr）：原生 DashScope 同步端点
 * `multimodal-generation`（input.messages + input_audio，parameters.format 必填）；
 * 响应顶层 `text`（qwen-audio-4-asr）或 `output.text`（qwen-audio-3.x-asr-flash）。
 */
function isQwenAudioNativeAsr(model: string): boolean {
  return /^qwen-audio-[\w.-]*asr/i.test(model) || /^qwen4-asr/i.test(model);
}

/** TTS 协议路由表（模型族 → 协议）；新增型号只改这里与对应分支。 */
type TtsRoute = 'qwen-audio-4' | 'qwen-audio' | 'qwen-tts' | 'cosyvoice';

function resolveTtsRoute(model: string): TtsRoute {
  if (isQwenAudio4Tts(model)) return 'qwen-audio-4';
  if (isQwenAudioTts(model)) return 'qwen-audio';
  if (isQwenTts(model)) return 'qwen-tts';
  return 'cosyvoice';
}

/** ASR 协议路由表（模型族 → 协议）。 */
type AsrRoute = 'dashscope-native' | 'compatible-chat';

function resolveAsrRoute(model: string): AsrRoute {
  return isQwenAudioNativeAsr(model) ? 'dashscope-native' : 'compatible-chat';
}

/** audioMime（可含 data URI 前缀）→ 百炼原生 ASR 的 parameters.format。 */
function audioFormatOf(audioMime: string): 'wav' | 'mp3' | 'opus' | null {
  const raw = audioMime.startsWith('data:') ? (audioMime.slice(5).split(';')[0] ?? '') : audioMime;
  switch (raw.toLowerCase()) {
    case 'audio/wav':
    case 'audio/x-wav':
    case 'audio/wave':
      return 'wav';
    case 'audio/mpeg':
    case 'audio/mp3':
      return 'mp3';
    case 'audio/ogg':
    case 'audio/opus':
      return 'opus';
    default:
      return null;
  }
}

/**
 * qwen-audio-tts 系列（音频生成，声音由参考音频驱动而非音色 id）：挂原生
 * SpeechSynthesizer 端点但请求体不同——文本放 `input.text_prompt`，不接
 * 受 voice/parameters（传了反而报错）。注意 flash 变体（如
 * qwen-audio-3.1-tts-flash）是实时（WebSocket）专用型号，HTTP 通道不可用；
 * HTTP 可用的是 next 等非实时型号（官方「音频生成 API 参考」）。
 */
function isQwenAudioTts(model: string): boolean {
  return /^qwen-audio-[\w.-]*tts/i.test(model);
}

/** 实时（WebSocket）专用的语音型号：HTTP 合成通道调不通，直接给出可操作的提示。 */
function realtimeOnlyTtsHint(model: string): string | null {
  if (/^qwen-audio-[\w.-]*tts[\w.-]*flash/i.test(model)) {
    return `${model} 是实时语音合成（WebSocket）专用型号，本应用的 HTTP 合成通道不支持；请改用 qwen-audio-3.1-tts-next（音频生成）或 qwen3-tts-flash（音色驱动）`;
  }
  if (/realtime$/i.test(model) || /-realtime-?\d/i.test(model)) {
    return `${model} 是实时（WebSocket）专用型号，本应用的 HTTP 合成通道不支持；请改用同系列的非实时型号`;
  }
  return null;
}

export const dashscopeAdapter: VendorAdapter = {
  async embed(ctx: VendorCallContext, model: string, texts: string[]): Promise<number[][]> {
    const route = nativeEmbeddingRoute(model);
    if (route !== null) return dashscopeNativeEmbed(ctx, model, texts, route);
    // text-embedding-v3/v4（与 Qwen3-Embedding 系列）走 OpenAI 兼容根。
    return openAICompatibleEmbed(ctx, model, texts);
  },

  async rerank(
    ctx: VendorCallContext,
    model: string,
    params: RerankParams,
  ): Promise<RerankResult> {
    // 原生 text-rerank 端点：query/documents 在 input 下，top_n 在 parameters 下。
    const response = await vendorFetch(
      `${trimTrailingSlash(apiRoot(ctx.baseUrl))}/api/v1/services/rerank/text-rerank/text-rerank`,
      ctx.apiKey,
      {
        json: {
          model,
          input: { query: params.query, documents: params.documents },
          parameters: {
            ...(params.topN !== undefined ? { top_n: params.topN } : {}),
            return_documents: false,
          },
        },
        timeoutMs: 60_000,
      },
      ctx.fetchImpl,
    );
    const data = response.json() as {
      output?: { results?: Array<{ index?: number; relevance_score?: number }> };
      usage?: unknown;
    };
    const results = parseRerankResults(data.output ?? {});
    if (results.length === 0) {
      throw new AppError('PROVIDER_UNAVAILABLE', '百炼重排接口未返回结果', {
        body: response.bodyText.slice(0, 300),
      });
    }
    const usage = parseRerankUsage(data.usage);
    return { results, ...(usage !== undefined ? { usage } : {}) };
  },

  understandImage(
    ctx: VendorCallContext,
    model: string,
    params: UnderstandImageParams,
  ): Promise<{ text: string }> {
    return openAICompatibleUnderstandImage(ctx, model, params);
  },

  async synthesizeSpeech(
    ctx: VendorCallContext,
    model: string,
    params: SpeechParams,
  ): Promise<SpeechResult> {
    // 四路分流（响应结构一致：output.audio.data 或 24h 有效下载直链）：
    // qwen-audio-4-tts → SpeechSynthesizer + input.{text,voice,format,rate}；
    // qwen-audio-3.x 音频生成系 → SpeechSynthesizer + input.text_prompt（无 voice）；
    // qwen3-tts 音色系 → multimodal-generation + parameters.voice；
    // cosyvoice → SpeechSynthesizer + parameters.voice（按代际默认音色）。
    const realtimeHint = realtimeOnlyTtsHint(model);
    if (realtimeHint !== null) throw new AppError('INVALID_INPUT', realtimeHint);
    const format = params.format ?? 'mp3';
    const root = trimTrailingSlash(apiRoot(ctx.baseUrl));
    const route = resolveTtsRoute(model);
    let endpoint: string;
    let body: Record<string, unknown>;
    switch (route) {
      case 'qwen-audio-4':
        endpoint = `${root}/api/v1/services/audio/tts/SpeechSynthesizer`;
        body = {
          model,
          input: {
            text: params.text,
            voice: params.voice ?? 'longanhuan_v4',
            format,
            ...(params.speed !== undefined ? { rate: params.speed } : {}),
          },
        };
        break;
      case 'qwen-audio':
        endpoint = `${root}/api/v1/services/audio/tts/SpeechSynthesizer`;
        body = { model, input: { text_prompt: params.text, format } };
        break;
      case 'qwen-tts':
        endpoint = `${root}/api/v1/services/aigc/multimodal-generation/generation`;
        body = {
          model,
          input: { text: params.text },
          parameters: {
            voice: params.voice ?? 'Cherry',
            format,
            ...(params.speed !== undefined ? { rate: params.speed } : {}),
          },
        };
        break;
      case 'cosyvoice':
        endpoint = `${root}/api/v1/services/audio/tts/SpeechSynthesizer`;
        body = {
          model,
          input: { text: params.text },
          parameters: {
            voice: params.voice ?? defaultVoice(model),
            format,
            ...(params.speed !== undefined ? { rate: params.speed } : {}),
          },
        };
        break;
    }
    const response = await vendorFetch(
      endpoint,
      ctx.apiKey,
      { json: body, timeoutMs: 120_000 },
      ctx.fetchImpl,
    );
    const data = response.json() as {
      output?: { audio?: { url?: string; data?: string } };
    };
    const audio = data.output?.audio;
    if (audio?.data) {
      return { audioBase64: audio.data, mimeType: speechMimeType(params.format) };
    }
    if (audio?.url) {
      // 结果是 24h 有效的下载直链（带签名，不能再带鉴权头），立即取回字节。
      const audioBase64 = await fetchBinaryBase64(audio.url, { timeoutMs: 120_000 }, ctx.fetchImpl);
      return { audioBase64, mimeType: speechMimeType(params.format) };
    }
    throw new AppError('PROVIDER_UNAVAILABLE', '百炼语音合成未返回音频', {
      body: response.bodyText.slice(0, 300),
    });
  },

  async transcribeSpeech(
    ctx: VendorCallContext,
    model: string,
    params: TranscriptionParams,
  ): Promise<TranscriptionResult> {
    const dataUri = params.audioMime.startsWith('data:')
      ? params.audioMime
      : `data:${params.audioMime};base64,${params.audioBase64}`;
    const route = resolveAsrRoute(model);
    if (route === 'dashscope-native') {
      // qwen-audio-4-asr / qwen-audio-3.x-asr-flash：原生同步端点
      // multimodal-generation，parameters.format 必填（wav / mp3 / opus）。
      const format = audioFormatOf(params.audioMime);
      if (format === null) {
        throw new AppError(
          'INVALID_INPUT',
          `${model} 仅支持 wav / mp3 / opus 音频输入（当前 ${params.audioMime}）`,
        );
      }
      const response = await vendorFetch(
        `${trimTrailingSlash(apiRoot(ctx.baseUrl))}/api/v1/services/aigc/multimodal-generation/generation`,
        ctx.apiKey,
        {
          json: {
            model,
            input: {
              messages: [
                {
                  role: 'user',
                  content: [{ type: 'input_audio', input_audio: { data: dataUri } }],
                },
              ],
            },
            parameters: {
              format,
              ...(params.language !== undefined ? { language_hints: [params.language] } : {}),
            },
          },
          timeoutMs: 120_000,
        },
        ctx.fetchImpl,
      );
      const data = response.json() as {
        text?: unknown;
        output?: { text?: unknown };
      };
      const text =
        typeof data.text === 'string'
          ? data.text
          : typeof data.output?.text === 'string'
            ? data.output.text
            : '';
      return { text };
    }
    // qwen3-asr-flash 兼容模式：音频作为 input_audio 内容块发给对话接口，回复即转写文本。
    const response = await vendorFetch(
      `${trimTrailingSlash(ctx.baseUrl)}/chat/completions`,
      ctx.apiKey,
      {
        json: {
          model,
          messages: [
            {
              role: 'user',
              content: [{ type: 'input_audio', input_audio: { data: dataUri } }],
            },
          ],
          ...(params.language !== undefined ? { asr_options: { language: params.language } } : {}),
        },
        timeoutMs: 120_000,
      },
      ctx.fetchImpl,
    );
    const data = response.json() as { choices?: Array<{ message?: { content?: unknown } }> };
    const content = data.choices?.[0]?.message?.content;
    const text = typeof content === 'string' ? content : '';
    return { text };
  },

  async openRealtime(
    ctx: VendorCallContext,
    model: string,
    params: RealtimeSessionParams,
  ): Promise<RealtimeSession> {
    // 厂商差异（wss 端点推导、鉴权、会话帧、事件映射）在 dashscope-realtime.ts 的
    // 协议描述里；会话生命周期由通用驱动 createRealtimeSession 统一处理。
    return createRealtimeSession(ctx, createDashscopeRealtimeProtocol(ctx, model), params);
  },
};
