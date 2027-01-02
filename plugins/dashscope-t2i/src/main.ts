import {
  definePlugin,
  host,
  PluginInvokeError,
  runPluginRuntime,
  type HostNetResponse,
} from '@kepcup/plugin-sdk';

/**
 * 百炼 Qwen-Image 文生图 / 图像编辑执行型插件（D125，形态 B）。
 *
 * 协议（官方《千问-图像生成与编辑 API参考》DashScope 异步调用）：
 * - 提交：`POST /api/v1/services/aigc/image-generation/generation`
 *   头 `Authorization: Bearer <apiKey>`、`Content-Type: application/json`、
 *   `X-DashScope-Async: enable`；体 `{ model, input: { messages: [{ role: 'user',
 *   content: [{ image }... , { text }] }] }, parameters }` → `output.task_id`。
 *   纯文生图只放 text；带参考图即图像编辑（Qwen-Image 3.5 / 2.1 支持 1–10 张，
 *   3.0 支持 1–3 张）。
 * - 轮询：`GET /api/v1/tasks/{task_id}`，`PENDING / RUNNING` 继续，`SUCCEEDED` 取
 *   `output.choices[].message.content[].image`（聚合全部 choice，跳过 finish_reason 非
 *   stop；PNG 直链，保留 24h）；`FAILED / CANCELED / UNKNOWN` 映射错误。
 *
 * 模型与参数差异（以官方文档为准）：
 * - `qwen-image-3.5`：新增 `prompt_extend_mode`（默认 `agent`，可选 `direct`）、
 *   `enable_thinking`、仅编辑可用的 `consistent_edit`（与 `force_rgba` 互斥，需参考图）、
 *   `force_rgba`（RGBA 透明底）；**不支持 `negative_prompt`**（忽略并记 warn）。
 * - `qwen-image-3.0` 系列：支持 `negative_prompt`；图像编辑时不支持 `agent` 改写模式。
 * - 通用：`size`（宽*高，像素面积 512*512–2048*2048，宽高比 ≤8:1；`auto` = 不传让
 *   模型自选）、`n`（1–6）、`prompt_extend`（默认 true）、`watermark`（默认 false）、
 *   `seed`（0–2147483647）。
 *
 * 为什么用异步而不是同步：同步接口要求单条 HTTP 连接挂到出图完成（含 prompt_extend
 * 常 60s+），任何网络抖动 / 代理超时都会让整次调用失败，且插件无法在等待中上报阶段或
 * 响应取消。异步提交是秒级短请求，轮询失败可重试，进度与取消都有自然的介入点。
 *
 * 超时：单次 `host.net.fetch` 由插件声明（`timeoutMs`，短请求 30s 足够）；整个调用的
 * 看门狗由清单 `runtime.timeouts['media.generateImage']`（5 分钟）声明——应用只钳制上限。
 *
 * 边界：网络只走 `host.net.fetch`（清单白名单 dashscope.aliyuncs.com，SSRF 由宿主
 * 守卫）；API Key 来自实例敏感字段（`runtime.instanceFields`，调用时注入
 * `ctx.credentials`，插件不落盘、不打日志、错误信息脱敏）；取消 = 尽快返回，不调用任务
 * 删除接口（服务端任务自然过期）。
 */

const API_BASE = 'https://dashscope.aliyuncs.com';
const SUBMIT_PATH = '/api/v1/services/aigc/image-generation/generation';
const POLL_INTERVAL_MS = 3_000;
/** 自设等待上限：低于清单声明的调用超时（300s），留 15s 给结果回传与错误处理。 */
const MAX_WAIT_MS = 285_000;
/** 单次网络请求超时：提交 / 轮询都是短请求，30s 足够；由插件声明（不是应用固定值）。 */
const NET_TIMEOUT_MS = 30_000;
const DEFAULT_SIZE = '1024*1024';
const DEFAULT_N = 1;
const MAX_N = 6;
const MAX_SEED = 2_147_483_647;
/** 输出像素总面积范围（官方：512*512 至 2048*2048）与宽高比上限 8:1。 */
const MIN_PIXELS = 512 * 512;
const MAX_PIXELS = 2048 * 2048;
const MAX_ASPECT_RATIO = 8;

interface DashscopeContentItem {
  text?: string;
  image?: string;
}

interface DashscopeChoice {
  message?: { content?: DashscopeContentItem[] };
  finish_reason?: string;
}

interface DashscopeBody {
  code?: string;
  message?: string;
  output?: {
    task_id?: string;
    task_status?: string;
    code?: string;
    message?: string;
    choices?: DashscopeChoice[];
  };
  request_id?: string;
}

/**
 * 聚合任务结果里的全部图片：`output.choices[]` 逐项 flatMap（`n>1` 时上游可能拆成多个
 * choice）；跳过 `finish_reason` 存在且不是 `stop` 的 choice（如内容过滤）；异步任务响应
 * 有时不带 `finish_reason`，视为可用。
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
  throw new PluginInvokeError('PROVIDER_UNAVAILABLE', `Qwen-Image 请求参数不合法：${message}`);
}

function isQwenImage35(model: string): boolean {
  return model.toLowerCase().startsWith('qwen-image-3.5');
}

function isQwenImage30(model: string): boolean {
  return model.toLowerCase().startsWith('qwen-image-3.0');
}

/**
 * 配额 / 欠费关键词（与 core `packages/core/src/media/http.ts` 的 QUOTA_MARKERS 同口径）。
 * 刻意不放 `exceed` / `insufficient` / `超出` 这类泛词——400 InvalidParameter 的参数长度
 * 提示（如 `prompt exceeds 4500 tokens`）会被误判成账户额度不足。
 */
const QUOTA_PATTERN =
  /quota|arrear(?:s|age)?|欠费|余额不足|额度不足|额度用尽|insufficient credit|free tier/i;
/** 限流关键词：`Throttling.RateQuota` 这类带 quota 的限流仍归限流，不是配额耗尽。 */
const RATE_LIMIT_PATTERN = /rate limit|throttl|too many requests|requests per|\bqps\b|\brpm\b/i;
/** 鉴权关键词：只匹配明确的 Key 无效 / 未认证表述，不含宽泛的 `api key`。 */
const AUTH_PATTERN =
  /invalid[\s_-]?api[\s_-]?key|invalid[\s_-]?access[\s_-]?key|unauthorized|authentication/i;

/**
 * 百炼对「model 不存在 / 与端点不匹配」的报错是 `url error, please check url!`，
 * 极易被误读成 URL 写错。补一条可操作指引：本端点接受哪些模型。
 */
const MODEL_ENDPOINT_HINT =
  '本条目请求的是百炼 qwen-image 异步接口（image-generation/generation），它只接受 ' +
  'qwen-image 系列模型（qwen-image-3.5 / qwen-image-3.0-pro / qwen-image-3.0 / ' +
  'qwen-image-2.1-pro / qwen-image-2.1-turbo）；可在该插件清单的条目 params.model 里' +
  '覆盖 model；z-image-turbo 等其它模型请使用独立插件，视频模型（*t2v）与 wan 文生图模型' +
  '不能用于本端点。';

function isUrlError(message: string): boolean {
  return /url error|check url/i.test(message);
}

/**
 * DashScope HTTP / 任务失败 → `PROVIDER_*`（61 §5），按状态码分派、只在对应状态上按词细分：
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
  apiKey?: string,
): never {
  const key = apiKey ?? '';
  const cleanCode = sanitizeText(code, 200, key);
  const cleanMessage = sanitizeText(message, 800, key);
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
  if (isUrlError(detail)) {
    throw new PluginInvokeError(
      'PROVIDER_UNAVAILABLE',
      `百炼图片生成失败：${detail}。${MODEL_ENDPOINT_HINT}`,
    );
  }
  const suffix =
    /model/i.test(detail) && /\bnot\b|invalid|unsupported|exist|unknown/i.test(detail)
      ? `。可用模型：qwen-image-3.5 / qwen-image-3.0-pro / qwen-image-3.0 / qwen-image-2.1-pro / qwen-image-2.1-turbo`
      : '';
  throw new PluginInvokeError('PROVIDER_UNAVAILABLE', `百炼图片生成失败：${detail}${suffix}`);
}

function cancelledError(): PluginInvokeError {
  return new PluginInvokeError('PROVIDER_UNAVAILABLE', '调用已取消，百炼任务将自然过期');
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

/** 一次宿主代理请求（短请求）：网络失败归一 UNAVAILABLE；非 2xx 走错误映射；可随 signal 取消。 */
async function dashscope(
  apiKey: string,
  pathAndQuery: string,
  init?: { method?: string; body?: string; signal?: AbortSignal },
): Promise<DashscopeBody> {
  const signal = init?.signal;
  let response: HostNetResponse;
  try {
    const fetched = host.net.fetch(`${API_BASE}${pathAndQuery}`, {
      method: init?.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(init?.body !== undefined
          ? { 'Content-Type': 'application/json', 'X-DashScope-Async': 'enable' }
          : {}),
      },
      ...(init?.body !== undefined ? { body: init.body } : {}),
      timeoutMs: NET_TIMEOUT_MS,
    });
    response = signal === undefined ? await fetched : await raceAbort(fetched, signal);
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
    const read = response.text();
    text = signal === undefined ? await read : await raceAbort(read, signal);
  } catch (error) {
    if (error instanceof PluginInvokeError) throw error;
    throw new PluginInvokeError(
      'PROVIDER_UNAVAILABLE',
      `读取百炼响应失败：${redactSecret(error instanceof Error ? error.message : String(error), apiKey)}`,
    );
  }
  const body = parseJson(text);
  if (!response.ok) {
    providerError(response.status, body.code, body.message ?? '', apiKey);
  }
  return body;
}

/**
 * 可取消的等待：abort 后立即 resolve，由调用方决定「尽快返回」。正常到时也要摘掉
 * abort 监听——长时间轮询（285s / 3s ≈ 95 次）不清理会累积监听器并触发
 * MaxListenersExceededWarning。
 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 输出尺寸归一（`宽x高` / `宽*高` → `宽*高`）；`auto` 返回 undefined（请求体省略
 * `size`，由模型按提示词自选）。校验官方取值范围：像素面积 512*512–2048*2048，
 * 宽高比不超过 8:1。
 */
function normalizeSize(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) invalidParams('size 不能为空');
  if (/^auto$/i.test(trimmed)) return undefined;
  const match = /^(\d+)\s*[*xX]\s*(\d+)$/.exec(trimmed);
  if (match === null) {
    invalidParams(
      `size「${compactText(trimmed, 40)}」格式不合法：应为「宽*高」（如 1024*1024）或 auto`,
    );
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
  const ratio = Math.max(width / height, height / width);
  if (ratio > MAX_ASPECT_RATIO) {
    invalidParams(`size ${width}*${height} 宽高比超出限制：长边与短边之比不得超过 8:1`);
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
            '百炼 API Key 未配置：请在插件详情的账号实例里填写后再试',
          );
        }
        // 条目 params 是清单默认值（size / n / prompt_extend / watermark 等），工具显式传参优先。
        const sizeRaw = params.size ?? stringParam(ctx.params['size']) ?? DEFAULT_SIZE;
        const size = normalizeSize(sizeRaw);
        const n = params.n ?? intParam(ctx.params['n']) ?? DEFAULT_N;
        if (!Number.isSafeInteger(n) || n < 1 || n > MAX_N) {
          invalidParams(`n 只能是 1–${MAX_N} 的整数（收到 ${String(n)}）`);
        }
        const seed = params.seed ?? intParam(ctx.params['seed']);
        if (seed !== undefined && (!Number.isSafeInteger(seed) || seed < 0 || seed > MAX_SEED)) {
          invalidParams(`seed 只能是 0–${MAX_SEED} 的整数`);
        }
        const promptExtend = boolParam(ctx.params['prompt_extend']) ?? true;
        const promptExtendModeRaw = stringParam(ctx.params['prompt_extend_mode']);
        let promptExtendMode: 'direct' | 'agent' | undefined;
        if (promptExtendModeRaw !== undefined) {
          const normalized = promptExtendModeRaw.toLowerCase();
          if (normalized !== 'direct' && normalized !== 'agent') {
            invalidParams(
              `prompt_extend_mode「${compactText(promptExtendModeRaw, 20)}」不支持：可选 direct / agent`,
            );
          }
          promptExtendMode = normalized;
        }
        const enableThinking = boolParam(ctx.params['enable_thinking']);
        const consistentEdit = boolParam(ctx.params['consistent_edit']);
        const forceRgba = boolParam(ctx.params['force_rgba']);
        const watermark = boolParam(ctx.params['watermark']) ?? false;
        // model 允许条目 params.model 覆盖：在售 id 会随版本更替（下线即报 url error），
        // 用户改清单即可换模型，无需改插件代码重新打包。
        const model = stringParam(ctx.params['model']) ?? ctx.model;
        if (typeof model !== 'string' || model.trim().length === 0) {
          invalidParams('model 不能为空');
        }
        const modelId = model.trim();
        const qwen35 = isQwenImage35(modelId);
        const qwen30 = isQwenImage30(modelId);

        const images = params.images ?? [];
        const maxImages = qwen30 ? 3 : 10;
        if (images.length > maxImages) {
          invalidParams(
            `参考图最多 ${maxImages} 张（当前 ${images.length} 张）；` +
              (qwen30 ? 'Qwen-Image 3.0 系列最多 3 张' : 'Qwen-Image 3.5 / 2.1 系列最多 10 张'),
          );
        }
        // 3.5 专属参数：非 3.5 条目传了这两个键（即便值是 false）一律本地拒绝，
        // 避免把 3.5 的参数照搬到 3.0 / 2.1 时被上游 400。
        if (consistentEdit !== undefined && !qwen35) {
          invalidParams('consistent_edit（持续编辑）仅 Qwen-Image 3.5 支持');
        }
        if (forceRgba !== undefined && !qwen35) {
          invalidParams('force_rgba（透明背景输出）仅 Qwen-Image 3.5 支持');
        }
        if (consistentEdit === true) {
          if (images.length === 0) invalidParams('consistent_edit 需要至少 1 张参考图');
          if (forceRgba === true) invalidParams('consistent_edit 与 force_rgba 互斥，不能同时开启');
        }
        if (promptExtendMode === 'agent' && images.length > 0 && !qwen35) {
          invalidParams(
            'prompt_extend_mode=agent 在 Qwen-Image 3.0 / 2.1 系列仅支持文生图，图像编辑请用 direct',
          );
        }

        // 负向提示词仅 Qwen-Image 3.0 系列支持：3.5 / 2.1 等其它模型即使传入也忽略并记 warn。
        const negativePrompt = params.negativePrompt ?? stringParam(ctx.params['negativePrompt']);
        let includeNegativePrompt = false;
        if (negativePrompt !== undefined) {
          if (qwen30) {
            includeNegativePrompt = true;
          } else {
            host.log.warn('当前模型不支持 negative_prompt（仅 Qwen-Image 3.0 系列支持），已忽略', {
              model: modelId,
            });
          }
        }

        const parameters: Record<string, unknown> = {
          n,
          prompt_extend: promptExtend,
          watermark,
        };
        if (size !== undefined) parameters.size = size;
        if (promptExtendMode !== undefined) parameters.prompt_extend_mode = promptExtendMode;
        if (enableThinking !== undefined) parameters.enable_thinking = enableThinking;
        if (qwen35 && consistentEdit === true) parameters.consistent_edit = true;
        if (qwen35 && forceRgba === true) parameters.force_rgba = true;
        if (includeNegativePrompt && negativePrompt !== undefined) {
          parameters.negative_prompt = negativePrompt;
        }
        if (seed !== undefined) parameters.seed = seed;

        host.progress({ phase: 'submitting', message: '正在提交百炼文生图任务' });
        const content: DashscopeContentItem[] = [
          ...images.map((image) => ({ image })),
          { text: params.prompt },
        ];
        const submitted = await dashscope(apiKey, SUBMIT_PATH, {
          method: 'POST',
          body: JSON.stringify({
            model: modelId,
            input: { messages: [{ role: 'user', content }] },
            parameters,
          }),
          signal: ctx.signal,
        });
        throwIfAborted(ctx.signal);
        const taskId = submitted.output?.task_id;
        if (taskId === undefined || taskId.length === 0) {
          providerError(
            200,
            submitted.code ?? submitted.output?.code,
            submitted.message ?? '百炼未返回 task_id',
            apiKey,
          );
        }
        host.log.info('百炼文生图任务已提交', { taskId, model: modelId, size, n });

        const startedAt = Date.now();
        let lastPercent = 5;
        host.progress({ phase: 'queued', percent: lastPercent, message: '任务已排队' });
        for (;;) {
          throwIfAborted(ctx.signal);
          await sleep(POLL_INTERVAL_MS, ctx.signal);
          throwIfAborted(ctx.signal);
          const polled = await dashscope(apiKey, `/api/v1/tasks/${encodeURIComponent(taskId)}`, {
            signal: ctx.signal,
          });
          throwIfAborted(ctx.signal);
          const output = polled.output ?? {};
          const status = output.task_status ?? '';
          if (status === 'SUCCEEDED') {
            const urls = extractImageUrls(output.choices);
            if (urls.length === 0) {
              providerError(
                200,
                output.code,
                output.message ?? '百炼任务成功但未返回图片地址',
                apiKey,
              );
            }
            host.progress({ phase: 'downloading', percent: 100, message: '图片已生成，正在取回' });
            return { images: urls.map((url) => ({ url })) };
          }
          if (status === 'FAILED' || status === 'CANCELED' || status === 'UNKNOWN') {
            providerError(200, output.code, output.message ?? `任务状态 ${status}`, apiKey);
          }
          const elapsed = Date.now() - startedAt;
          // 百分比估算：10% 起步，每秒 +1%，上限 90%（成功前不冒充 100%）。
          const nextPercent = Math.min(90, 10 + Math.floor(elapsed / 1000));
          if (nextPercent > lastPercent) {
            lastPercent = nextPercent;
            host.progress({
              phase: status === 'PENDING' ? 'queued' : 'generating',
              percent: nextPercent,
              message: status === 'PENDING' ? '任务已排队' : '正在生成图片',
            });
          }
          if (elapsed > MAX_WAIT_MS) {
            throw new PluginInvokeError(
              'PROVIDER_UNAVAILABLE',
              '百炼文生图等待超时（服务端任务可能仍在生成，可稍后重试）',
            );
          }
        }
      },
    },
  },
});

runPluginRuntime(plugin);
