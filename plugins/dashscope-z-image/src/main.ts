import {
  definePlugin,
  host,
  PluginInvokeError,
  runPluginRuntime,
  type HostNetResponse,
} from '@kepcup/plugin-sdk';

/**
 * 百炼 Z-Image Turbo 文生图执行型插件（D125，形态 B）。
 *
 * 协议（官方《Z-Image API参考》DashScope HTTP 同步调用）：
 * - 请求：`POST /api/v1/services/aigc/multimodal-generation/generation`
 *   头 `Authorization: Bearer <apiKey>`、`Content-Type: application/json`；
 *   体 `{ model: 'z-image-turbo', input: { messages: [{ role: 'user',
 *   content: [{ text }] }] }, parameters: { size, prompt_extend, seed? } }`
 *   → `output.choices[0].message.content[].image`（PNG 直链，保留 24h）。
 * - 仅支持文生图：只接受 1 个 text 内容块，固定生成 1 张，不支持参考图 / 图像编辑，
 *   不支持负向提示词与水印参数；也没有步数（steps）参数。
 * - `size`：格式「宽*高」，总像素 512*512–2048*2048（官方默认 1024*1536，推荐区间
 *   1024*1024–1536*1536）。
 * - `prompt_extend`：默认 false（开启智能改写会增加耗时并按「思考」档计费）。
 * - `seed`：整数 0–2147483647。
 *
 * 为什么用同步：Z-Image Turbo 本身是极速模型（官方「快速生图」），单次请求直接返回
 * 图片 URL；同步接口即可，避免多余轮询。单次网络请求由插件声明 240s 超时（含
 * prompt_extend 思考耗时），调用级看门狗由清单 `runtime.timeouts['media.generateImage']`
 * 声明（300s）——应用只钳制上限。
 *
 * 边界：网络只走 `host.net.fetch`（清单白名单 dashscope.aliyuncs.com，SSRF 由宿主
 * 守卫）；API Key 来自实例敏感字段（`ctx.credentials`，不落盘、不打日志、错误脱敏）；
 * 取消 = 立即返回「调用已取消」，不重试、不补发请求。
 */

const API_BASE = 'https://dashscope.aliyuncs.com';
const SYNC_PATH = '/api/v1/services/aigc/multimodal-generation/generation';
const MODEL = 'z-image-turbo';
/** 单次网络请求超时：同步出图，给 prompt_extend 思考留足时间（低于 300s 调用看门狗）。 */
const NET_TIMEOUT_MS = 240_000;
const DEFAULT_SIZE = '1024*1024';
const MAX_SEED = 2_147_483_647;
/** 输出图像总像素范围（官方：512*512 至 2048*2048）。 */
const MIN_PIXELS = 512 * 512;
const MAX_PIXELS = 2048 * 2048;
/** 模型 id 允许的来源：条目 model / params.model 覆盖（防非法字符，不限制必须为当前唯一值）。 */
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

interface DashscopeContentItem {
  text?: string;
  image?: string;
}

interface DashscopeChoice {
  message?: { content?: DashscopeContentItem[]; role?: string };
  finish_reason?: string;
}

interface DashscopeBody {
  code?: string;
  message?: string;
  output?: {
    choices?: DashscopeChoice[];
    code?: string;
    message?: string;
  };
  request_id?: string;
}

/**
 * 聚合响应里的全部图片：`output.choices[]` 逐项 flatMap（不只看 choices[0]）；
 * 跳过 `finish_reason` 存在且不是 `stop` 的 choice（如内容过滤）；
 * 响应不带 `finish_reason` 时视为可用。
 */
function extractImageUrls(choices: DashscopeChoice[] | undefined): string[] {
  return (choices ?? [])
    .filter((choice) => choice.finish_reason === undefined || choice.finish_reason === 'stop')
    .flatMap((choice) => choice.message?.content ?? [])
    .map((item) => item.image)
    .filter((url): url is string => typeof url === 'string' && url.length > 0);
}

function parseJson(text: string): DashscopeBody {
  try {
    const value = JSON.parse(text) as unknown;
    return value !== null && typeof value === 'object' ? (value as DashscopeBody) : {};
  } catch {
    return {};
  }
}

function compactText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  let cleaned = '';
  for (const char of value) {
    const code = char.charCodeAt(0);
    cleaned += code < 0x20 || code === 0x7f ? ' ' : char;
  }
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * 把已解析的凭据值从文本里抹掉（错误回显 / 日志下行的最后一道防线）。
 * 少于 8 个字符的值不替换：误配极短 Key 时盲替换会把正常文案整段破坏。
 */
function redactSecret(text: string, secret: string): string {
  if (secret.length < 8) return text;
  let out = text.split(secret).join('[REDACTED]');
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret) out = out.split(encoded).join('[REDACTED]');
  return out;
}

/** 先脱敏再截断：截断发生在脱敏之后，避免 Key 跨第 max 个字符边界时残留前缀。 */
function sanitizeText(value: string | undefined, max: number, apiKey: string): string {
  return compactText(redactSecret(value ?? '', apiKey), max);
}

function stringParam(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function intParam(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

function boolParam(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function invalidParams(message: string): never {
  throw new PluginInvokeError('PROVIDER_UNAVAILABLE', `Z-Image 请求参数不合法：${message}`);
}

function cancelledError(): PluginInvokeError {
  return new PluginInvokeError('PROVIDER_UNAVAILABLE', '调用已取消');
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw cancelledError();
}

/** 让在途 promise 与取消信号竞速：abort 时立刻以「调用已取消」拒绝（底层请求由宿主收尾）。 */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(cancelledError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(cancelledError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * 配额 / 欠费关键词（与 core `packages/core/src/media/http.ts` 的 QUOTA_MARKERS 同口径）。
 * 刻意不放 `exceed` / `insufficient` / `超出` 这类泛词——400 InvalidParameter 的参数提示
 * （如 `size exceeds ...`）会被误判成账户额度不足。
 */
const QUOTA_PATTERN =
  /quota|arrear(?:s|age)?|欠费|余额不足|额度不足|额度用尽|insufficient credit|free tier/i;
/** 限流关键词：`Throttling.RateQuota` 这类带 quota 的限流仍归限流，不是配额耗尽。 */
const RATE_LIMIT_PATTERN = /rate limit|throttl|too many requests|requests per|\bqps\b|\brpm\b/i;
/** 鉴权关键词：只匹配明确的 Key 无效 / 未认证表述，不含宽泛的 `api key`。 */
const AUTH_PATTERN =
  /invalid[\s_-]?api[\s_-]?key|invalid[\s_-]?access[\s_-]?key|unauthorized|authentication/i;

/**
 * DashScope HTTP / 响应失败 → `PROVIDER_*`（61 §5），按状态码分派、只在对应状态上按词细分：
 * - 401 → AUTH_FAILED；
 * - 402 → QUOTA；
 * - 403 → 命中配额词为 QUOTA，否则 UNAVAILABLE；
 * - 429 → 仅命中配额词且不是限流词时为 QUOTA，否则 RATE_LIMITED；
 * - 其余 4xx：只有明确的 Key 无效词才归 AUTH_FAILED（如 400 InvalidApiKey），参数错误等
 *   一律 UNAVAILABLE；5xx → UNAVAILABLE。
 */
function providerError(
  status: number,
  code: string | undefined,
  message: string,
  apiKey: string,
): never {
  const cleanCode = sanitizeText(code, 200, apiKey);
  const cleanMessage = sanitizeText(message, 800, apiKey);
  const detail =
    cleanMessage.length > 0 ? cleanMessage : cleanCode.length > 0 ? cleanCode : `HTTP ${status}`;
  const haystack = `${cleanCode} ${cleanMessage}`;
  if (status === 401) {
    throw new PluginInvokeError('PROVIDER_AUTH_FAILED', `百炼鉴权失败：${detail}`);
  }
  if (status === 402) {
    throw new PluginInvokeError('PROVIDER_QUOTA', `百炼账户额度不足：${detail}`);
  }
  if (status === 403 && QUOTA_PATTERN.test(haystack)) {
    throw new PluginInvokeError('PROVIDER_QUOTA', `百炼账户额度不足：${detail}`);
  }
  if (status === 429) {
    if (QUOTA_PATTERN.test(haystack) && !RATE_LIMIT_PATTERN.test(haystack)) {
      throw new PluginInvokeError('PROVIDER_QUOTA', `百炼账户额度不足：${detail}`);
    }
    throw new PluginInvokeError('PROVIDER_RATE_LIMITED', `百炼请求过于频繁：${detail}`);
  }
  if (status >= 400 && status < 500 && status !== 403 && AUTH_PATTERN.test(haystack)) {
    throw new PluginInvokeError('PROVIDER_AUTH_FAILED', `百炼鉴权失败：${detail}`);
  }
  const suffix =
    /model/i.test(detail) && /\bnot\b|invalid|unsupported|exist|unknown/i.test(detail)
      ? '。Z-Image 可用模型：z-image-turbo'
      : '';
  throw new PluginInvokeError('PROVIDER_UNAVAILABLE', `百炼 Z-Image 请求失败：${detail}${suffix}`);
}

/** 输出尺寸归一（`宽x高` / `宽*高` → `宽*高`）；校验总像素 512*512–2048*2048。 */
function normalizeSize(raw: string): string {
  const trimmed = raw.trim();
  const match = /^(\d+)\s*[*xX]\s*(\d+)$/.exec(trimmed);
  if (match === null) {
    invalidParams(`size「${compactText(trimmed, 40)}」格式不合法：应为「宽*高」（如 1024*1024）`);
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    invalidParams(`size「${compactText(trimmed, 40)}」的宽高必须是正整数`);
  }
  const pixels = width * height;
  if (pixels < MIN_PIXELS || pixels > MAX_PIXELS) {
    invalidParams(`size ${width}*${height} 超出范围：输出图像总像素须在 512*512 至 2048*2048 之间`);
  }
  return `${width}*${height}`;
}

const plugin = definePlugin({
  contracts: {
    media: {
      async generateImage(ctx, params) {
        throwIfAborted(ctx.signal);
        const rawKey = ctx.credentials['apiKey'];
        const apiKey = typeof rawKey === 'string' ? rawKey.trim() : '';
        if (apiKey.length === 0) {
          throw new PluginInvokeError(
            'PROVIDER_AUTH_FAILED',
            '百炼 API Key 未配置：请在 扩展中心 → 已安装 → Z-Image Turbo 文生图 → 管理 里为该账号填写后重试',
          );
        }
        const model = (stringParam(ctx.params['model']) ?? ctx.model ?? MODEL).trim();
        if (!MODEL_PATTERN.test(model)) {
          invalidParams(`model「${compactText(model, 60)}」格式不合法（当前可用 z-image-turbo）`);
        }
        if (params.images !== undefined && params.images.length > 0) {
          invalidParams('Z-Image Turbo 仅支持文生图，不支持参考图或图像编辑');
        }
        if (params.n !== undefined && params.n !== 1) {
          invalidParams('Z-Image Turbo 每次固定生成 1 张（n 只能为 1）');
        }
        if (params.negativePrompt !== undefined) {
          invalidParams('Z-Image Turbo 接口不支持负向提示词（negativePrompt）');
        }
        const size = normalizeSize(params.size ?? stringParam(ctx.params['size']) ?? DEFAULT_SIZE);
        const promptExtend = boolParam(ctx.params['prompt_extend']) ?? false;
        const seed = params.seed ?? intParam(ctx.params['seed']);
        if (seed !== undefined && (!Number.isSafeInteger(seed) || seed < 0 || seed > MAX_SEED)) {
          invalidParams(`seed 只能是 0–${MAX_SEED} 的整数`);
        }

        host.progress({ phase: 'submitting', message: '正在提交 Z-Image 文生图任务' });
        const body = JSON.stringify({
          model,
          input: { messages: [{ role: 'user', content: [{ text: params.prompt }] }] },
          parameters: {
            size,
            prompt_extend: promptExtend,
            ...(seed !== undefined ? { seed } : {}),
          },
        });
        let response: HostNetResponse;
        try {
          const fetched = host.net.fetch(`${API_BASE}${SYNC_PATH}`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            body,
            timeoutMs: NET_TIMEOUT_MS,
          });
          response = await raceAbort(fetched, ctx.signal);
        } catch (error) {
          if (error instanceof PluginInvokeError) throw error;
          const code = (error as { code?: string } | undefined)?.code;
          const message = error instanceof Error ? error.message : String(error);
          throw new PluginInvokeError(
            'PROVIDER_UNAVAILABLE',
            code === 'PLUGIN_NETWORK_DENIED'
              ? `百炼域名被宿主网络白名单拒绝：${redactSecret(message, apiKey)}`
              : `无法连接百炼服务：${redactSecret(message, apiKey)}`,
          );
        }
        let text: string;
        try {
          text = await raceAbort(response.text(), ctx.signal);
        } catch (error) {
          if (error instanceof PluginInvokeError) throw error;
          throw new PluginInvokeError(
            'PROVIDER_UNAVAILABLE',
            `读取百炼响应失败：${redactSecret(error instanceof Error ? error.message : String(error), apiKey)}`,
          );
        }
        const parsed = parseJson(text);
        if (!response.ok) {
          providerError(response.status, parsed.code, parsed.message ?? '', apiKey);
        }
        throwIfAborted(ctx.signal);
        const output = parsed.output ?? {};
        const urls = extractImageUrls(output.choices);
        if (urls.length === 0) {
          providerError(
            200,
            parsed.code ?? output.code,
            parsed.message ?? output.message ?? '百炼未返回图片地址',
            apiKey,
          );
        }
        host.log.info('Z-Image 文生图完成', { model, size, images: urls.length });
        host.progress({ phase: 'downloading', percent: 100, message: '图片已生成，正在取回' });
        return { images: urls.map((url) => ({ url })) };
      },
    },
  },
});

runPluginRuntime(plugin);
