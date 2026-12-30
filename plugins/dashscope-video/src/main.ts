import {
  definePlugin,
  host,
  PluginInvokeError,
  runPluginRuntime,
  type HostNetResponse,
  type MediaCallContext,
} from '@kepcup/plugin-sdk';

/**
 * 百炼 HappyWan 视频生成（D125 执行型插件，形态 B）。
 *
 * 与内置 DashScope 引擎不同，HappyWan 系列只支持**业务空间专属域名**
 * `https://{WorkspaceId}.{region}.maas.aliyuncs.com`，不支持 dashscope.aliyuncs.com；
 * 模型、Endpoint、API Key 与业务空间必须属于同一地域（官方 API 参考「适用范围」）。
 * 因此实例字段除 API Key 外还要填「业务空间 ID」与「地域」——非敏感字段在进程握手
 * （`init.instances`）时拿到，按 `instanceId` 缓存；多实例各自隔离。
 *
 * 协议（官方 HappyWan 视频生成 API 参考）：
 * - 提交：`POST /api/v1/services/aigc/video-generation/video-synthesis`
 *   头 `Authorization: Bearer <apiKey>`、`Content-Type: application/json`、
 *   `X-DashScope-Async: enable`；体 `{ model: 'happywan' | 'happywan-prime',
 *   input: { prompt, media? }, parameters: { reference_task_type, resolution, ratio,
 *   duration, audio, dynamic_range?, return_last_frame, output_format, watermark } }`
 *   → `output.task_id`（秒级返回，不等成片）。
 * - 轮询：`GET /api/v1/tasks/{task_id}`，`output.task_status`：
 *   `PENDING / RUNNING / SUCCEEDED / FAILED / CANCELED / UNKNOWN`；成功取
 *   `output.video_url`（视频链接与任务查询均保留 24 小时，应用会立即下载落附件）。
 * - 取消：`POST /api/v1/tasks/{task_id}/cancel`，**仅 PENDING 状态可取消**。
 *
 * 宿主 `video` 媒体契约的异步三方法：`submitVideo` 只提交并返回 `{ taskId }`；
 * `videoStatus` 把厂商状态映射为 `queued / running / succeeded / failed`；
 * `cancelVideo` 调取消接口。产物下载与落附件永远在 core 侧（61 §3.2），插件只返回
 * 厂商 URL。
 *
 * 边界：网络只走 `host.net.fetch`（清单白名单 `*.maas.aliyuncs.com`，SSRF 由宿主
 * 守卫）；API Key 来自实例敏感字段（`ctx.credentials`，不落盘、不打日志）；单次
 * 请求 30s；调用级看门狗由清单 `runtime.timeouts` 声明（90s）。宿主 generate_video
 * 工具当前只传 `prompt`（可选 `model`），其余生成参数（分辨率 / 画幅 / 时长 / 有声 /
 * 参考素材等）经条目 `params` 默认值提供。
 */

const DEFAULT_RESOLUTION = '720P';
const DEFAULT_RATIO = 'adaptive';
const DEFAULT_DURATION = 5;
const DEFAULT_REGION = 'cn-beijing';
/** 单次网络请求超时（提交 / 查询 / 取消都是短请求，30s 足够）。 */
const NET_TIMEOUT_MS = 30_000;

const SUBMIT_PATH = '/api/v1/services/aigc/video-generation/video-synthesis';
const TASK_PATH_PREFIX = '/api/v1/tasks/';

const REGIONS: readonly string[] = [
  'cn-beijing',
  'ap-southeast-1',
  'ap-northeast-1',
  'eu-central-1',
  'us-east-1',
  'cn-hongkong',
];
const REGION_SET: ReadonlySet<string> = new Set(REGIONS);
/** 业务空间 ID 作为域名标签：只允许 DNS 标签字符（防拼接域名逃逸）。 */
const WORKSPACE_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** 4K / HDR 仅优速版（happywan-prime / happywan-prime-us）支持。 */
const PRIME_MODELS: ReadonlySet<string> = new Set(['happywan-prime', 'happywan-prime-us']);

const RESOLUTIONS: ReadonlySet<string> = new Set(['480P', '720P', '1080P', '4K']);
const RATIOS: ReadonlySet<string> = new Set([
  'adaptive',
  '21:9',
  '16:9',
  '4:3',
  '1:1',
  '3:4',
  '9:16',
  'uhd',
  'dci',
]);
const TASK_TYPES: ReadonlySet<string> = new Set(['auto', 'reference', 'edit', 'extend']);
const MEDIA_TYPES: ReadonlySet<string> = new Set([
  'first_frame',
  'last_frame',
  'reference_image',
  'reference_video',
  'reference_audio',
]);
type MediaType =
  'first_frame' | 'last_frame' | 'reference_image' | 'reference_video' | 'reference_audio';
type TaskType = 'auto' | 'reference' | 'edit' | 'extend';

const MEDIA_LIMITS: Readonly<Record<MediaType, number>> = {
  first_frame: 1,
  last_frame: 1,
  reference_image: 50,
  reference_video: 10,
  reference_audio: 10,
};
/** 参考素材合计上限（图片 50 + 视频 10 + 音频 10）。 */
const MEDIA_TOTAL_LIMIT = 70;

interface MediaItem {
  type: MediaType;
  url: string;
}

interface InstanceConfig {
  workspaceId: string;
  region: string;
}

interface DashScopeBody {
  code?: string;
  message?: string;
  request_id?: string;
  output?: {
    task_id?: string;
    task_status?: string;
    video_url?: string;
    last_frame_url?: string;
    output_format?: string;
    code?: string;
    message?: string;
  };
}

interface SubmitInput {
  prompt: string;
  images?: string[];
  resolution?: string;
  ratio?: string;
  size?: string;
  duration?: number;
}

/** 实例 id → 非敏感配置（握手 init.instances 注入；敏感字段只走 ctx.credentials）。 */
const instanceConfigs = new Map<string, InstanceConfig>();
/** 每个任务最近一次已上报的进度阶段（跨 videoStatus 轮询去重）。 */
const lastProgressPhase = new Map<string, string>();

function parseJson(text: string): DashScopeBody {
  try {
    const value = JSON.parse(text) as unknown;
    return value !== null && typeof value === 'object' ? (value as DashScopeBody) : {};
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

function stringParam(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function numberParam(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function boolParam(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function invalidParams(message: string): never {
  throw new PluginInvokeError('PROVIDER_UNAVAILABLE', `HappyWan 请求参数不合法：${message}`);
}

/**
 * 配额 / 欠费关键词（与 core `packages/core/src/media/http.ts` 的 QUOTA_MARKERS 同口径）。
 * 刻意不放 `exceed` / `insufficient` / `超出` 这类泛词——400 InvalidParameter 的参数长度
 * 提示（如 `duration exceeds 45 seconds`）会被误判成账户额度不足。
 */
const QUOTA_PATTERN =
  /quota|arrear(?:s|age)?|欠费|余额不足|额度不足|额度用尽|insufficient credit|free tier/i;
/** 限流关键词：`Throttling.RateQuota` 这类带 quota 的限流仍归限流，不是配额耗尽。 */
const RATE_LIMIT_PATTERN = /rate limit|throttl|too many requests|requests per|\bqps\b|\brpm\b/i;
/** 鉴权关键词：只匹配明确的 Key 无效 / 未认证表述，不含宽泛的 `api key`。 */
const AUTH_PATTERN =
  /invalid[\s_-]?api[\s_-]?key|invalid[\s_-]?access[\s_-]?key|unauthorized|authentication/i;

/**
 * DashScope HTTP → `PROVIDER_*`（61 §5），按状态码分派、只在对应状态上按词细分：
 * - 401 → AUTH_FAILED；
 * - 402 → QUOTA；
 * - 403 → 命中配额词为 QUOTA，否则 UNAVAILABLE（附业务空间 / 地域指引）；
 * - 429 → 仅命中配额词且不是限流词时为 QUOTA，否则 RATE_LIMITED；
 * - 其余 4xx：只有明确的 Key 无效词才归 AUTH_FAILED（如 400 InvalidApiKey），参数错误等
 *   一律 UNAVAILABLE；5xx → UNAVAILABLE。
 */
function providerError(status: number, code: string | undefined, message: string): never {
  const detail = compactText(message, 800) || compactText(code, 200) || `HTTP ${status}`;
  const haystack = `${code ?? ''} ${detail}`;
  if (status === 401) {
    throw new PluginInvokeError(
      'PROVIDER_AUTH_FAILED',
      `百炼鉴权失败：${detail}。请检查 API Key 是否有效，且 API Key、业务空间 ID 与地域属于同一地域`,
    );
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
    throw new PluginInvokeError(
      'PROVIDER_AUTH_FAILED',
      `百炼鉴权失败：${detail}。请检查 API Key 是否有效，且 API Key、业务空间 ID 与地域属于同一地域`,
    );
  }
  const hints: string[] = [];
  if (
    status === 403 ||
    /workspace|accessdenied|forbidden|business\s*space|not\s*authorized/i.test(haystack)
  ) {
    hints.push(
      '请确认实例里的业务空间 ID、地域与 API Key 匹配（HappyWan 只能经 {WorkspaceId}.{region}.maas.aliyuncs.com 调用）',
    );
  }
  if (/model/i.test(detail) && /not|invalid|unsupported|exist|unknown/i.test(detail)) {
    hints.push('HappyWan 可用模型：happywan（标准版） / happywan-prime（优速版）');
  }
  const suffix = hints.length > 0 ? `。${hints.join('；')}` : '';
  throw new PluginInvokeError('PROVIDER_UNAVAILABLE', `百炼 HappyWan 请求失败：${detail}${suffix}`);
}

function cancelledError(): PluginInvokeError {
  return new PluginInvokeError('PROVIDER_UNAVAILABLE', '调用已取消');
}

/** 调用开始前 / 一步完成后检查取消信号。 */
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

function taskPath(taskId: string): string {
  return `${TASK_PATH_PREFIX}${encodeURIComponent(taskId)}`;
}

/**
 * 实例配置 → 业务空间专属 origin。未填 / 格式错误 / 地域不支持都给出可操作错误，
 * 不发任何网络请求（同时杜绝拼接 URL 逃逸）。
 */
function workspaceBaseUrl(config: InstanceConfig): string {
  const workspaceId = config.workspaceId.trim().toLowerCase();
  if (workspaceId.length === 0) {
    throw new PluginInvokeError(
      'PROVIDER_AUTH_FAILED',
      '业务空间 ID 未配置：请在 扩展中心 → 已安装 → HappyWan 视频生成 → 管理 里为该账号填写「业务空间 ID」（百炼控制台业务空间详情里查看）',
    );
  }
  if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
    throw new PluginInvokeError(
      'PROVIDER_AUTH_FAILED',
      '业务空间 ID 格式不正确：只填 {WorkspaceId} 本身（如 llm-xxxx），不要带 http://、地域或域名后缀',
    );
  }
  const regionRaw = config.region.trim().toLowerCase();
  const region = regionRaw.length === 0 ? DEFAULT_REGION : regionRaw;
  if (!REGION_SET.has(region)) {
    throw new PluginInvokeError(
      'PROVIDER_AUTH_FAILED',
      `地域「${compactText(regionRaw, 40)}」不受支持：可选 ${REGIONS.join(' / ')}`,
    );
  }
  return `https://${workspaceId}.${region}.maas.aliyuncs.com`;
}

/** 取本次调用的凭据与实例 origin（API Key 缺失 → PROVIDER_AUTH_FAILED，工具转 SETUP_REQUIRED）。 */
function resolveCallContext(ctx: MediaCallContext): { baseUrl: string; apiKey: string } {
  const rawKey = ctx.credentials['apiKey'];
  const apiKey = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (apiKey.length === 0) {
    throw new PluginInvokeError(
      'PROVIDER_AUTH_FAILED',
      '百炼 API Key 未配置：请在 扩展中心 → 已安装 → HappyWan 视频生成 → 管理 里为该账号填写后重试',
    );
  }
  if (ctx.instanceId.length === 0) {
    throw new PluginInvokeError(
      'PROVIDER_AUTH_FAILED',
      '调用缺少 HappyWan 账号实例上下文：请在 扩展中心 → 已安装 → HappyWan 视频生成 → 管理 添加账号实例，并在 Bot 详情勾选条目',
    );
  }
  const config = instanceConfigs.get(ctx.instanceId);
  if (config === undefined) {
    throw new PluginInvokeError(
      'PROVIDER_AUTH_FAILED',
      '未找到该账号实例的业务空间配置：请在 扩展中心 → 已安装 → HappyWan 视频生成 → 管理 里为该账号填写「业务空间 ID」；若刚添加或修改过实例，请重启 KepCup 应用（或在扩展中心停用本插件后再启用）后重试',
    );
  }
  return { baseUrl: workspaceBaseUrl(config), apiKey };
}

interface ApiInit {
  method?: string;
  body?: string;
  /** 提交任务时必须带 `X-DashScope-Async: enable`。 */
  asyncSubmit?: boolean;
  /** 传入后请求在途可被取消：abort 立即以「调用已取消」抛错。 */
  signal?: AbortSignal;
}

/** 一次宿主代理请求：网络失败归一 UNAVAILABLE；非 2xx 走错误映射；可随 signal 取消。 */
async function callApi(apiKey: string, url: string, init?: ApiInit): Promise<DashScopeBody> {
  const signal = init?.signal;
  let response: HostNetResponse;
  try {
    const fetched = host.net.fetch(url, {
      method: init?.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.asyncSubmit === true ? { 'X-DashScope-Async': 'enable' } : {}),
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
        ? `百炼域名被宿主网络白名单拒绝：${message}`
        : `无法连接百炼服务：${message}`,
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
      `读取百炼响应失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const body = parseJson(text);
  if (!response.ok) {
    providerError(response.status, body.code, body.message ?? '');
  }
  return body;
}

/** `host.progress` 的阶段去重上报（同任务同阶段只在变化时上报一次）。 */
function reportProgress(
  key: string,
  phase: string,
  payload: { phase: string; percent?: number; message?: string },
): void {
  if (lastProgressPhase.get(key) === phase) return;
  if (lastProgressPhase.size > 200) lastProgressPhase.clear();
  lastProgressPhase.set(key, phase);
  host.progress(payload);
}

function clearProgress(key: string): void {
  lastProgressPhase.delete(key);
}

function normalizeRatio(value: string): string | null {
  const lower = value.trim().toLowerCase();
  if (!RATIOS.has(lower)) return null;
  if (lower === 'uhd') return 'UHD';
  if (lower === 'dci') return 'DCI';
  return lower;
}

/** 参考素材：`params.images`（Wire 形状，首帧 / 首尾帧）优先，否则取条目 `params.media`。 */
function resolveMedia(ctx: MediaCallContext, params: SubmitInput): MediaItem[] {
  if (Array.isArray(params.images) && params.images.length > 0) {
    const urls: string[] = [];
    for (const [index, value] of params.images.entries()) {
      if (typeof value !== 'string' || value.trim().length === 0) {
        invalidParams(`images[${index}] 不能为空`);
      }
      urls.push(value);
    }
    if (urls.length > 2) {
      invalidParams(
        'images 只支持 1 张首帧或 2 张首尾帧；参考图 / 参考视频 / 参考音频请在条目 params.media 里指定',
      );
    }
    const items: MediaItem[] = [{ type: 'first_frame', url: urls[0]! }];
    if (urls.length === 2) items.push({ type: 'last_frame', url: urls[1]! });
    return items;
  }
  const raw = ctx.params['media'];
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    invalidParams('参数 media 必须是 [{ type, url }] 数组');
  }
  const items: MediaItem[] = [];
  for (const [index, entry] of raw.entries()) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      invalidParams(`media[${index}] 必须是 { type, url } 对象`);
    }
    const record = entry as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== 'type' && key !== 'url') {
        invalidParams(`media[${index}] 含不支持的字段 ${key}`);
      }
    }
    const type = typeof record['type'] === 'string' ? record['type'].trim() : '';
    const url = typeof record['url'] === 'string' ? record['url'].trim() : '';
    if (!MEDIA_TYPES.has(type)) {
      invalidParams(
        `media[${index}].type「${compactText(type, 40)}」不支持：可选 first_frame / last_frame / reference_image / reference_video / reference_audio`,
      );
    }
    if (url.length === 0) invalidParams(`media[${index}].url 不能为空`);
    items.push({ type: type as MediaType, url });
  }
  return items;
}

function validateMedia(media: readonly MediaItem[], taskType: TaskType): void {
  if (media.length === 0) {
    if (taskType === 'edit')
      invalidParams('reference_task_type=edit 至少需要 1 段 reference_video 素材');
    if (taskType === 'extend')
      invalidParams('reference_task_type=extend 至少需要 1 段 reference_video 素材');
    if (taskType === 'reference')
      invalidParams('reference_task_type=reference 至少需要 1 个 reference_* 素材');
    return;
  }
  const counts: Record<MediaType, number> = {
    first_frame: 0,
    last_frame: 0,
    reference_image: 0,
    reference_video: 0,
    reference_audio: 0,
  };
  for (const item of media) counts[item.type] += 1;
  for (const type of MEDIA_TYPES) {
    const limit = MEDIA_LIMITS[type as MediaType];
    if (counts[type as MediaType] > limit) {
      invalidParams(`media 中 ${type} 最多 ${limit} 个`);
    }
  }
  const frames = counts.first_frame + counts.last_frame;
  const references = counts.reference_image + counts.reference_video + counts.reference_audio;
  if (frames > 0 && references > 0) {
    invalidParams(
      'first_frame / last_frame 不能与 reference_image / reference_video / reference_audio 混用',
    );
  }
  if (references > MEDIA_TOTAL_LIMIT) {
    invalidParams(`参考素材合计最多 ${MEDIA_TOTAL_LIMIT} 个`);
  }
  if (taskType === 'edit' && counts.reference_video < 1) {
    invalidParams('reference_task_type=edit 至少需要 1 段 reference_video 素材');
  }
  if (taskType === 'extend') {
    if (counts.reference_video < 1)
      invalidParams('reference_task_type=extend 至少需要 1 段 reference_video 素材');
    if (counts.reference_image + counts.reference_audio + frames > 0) {
      invalidParams('reference_task_type=extend 仅支持 reference_video，不能混入图片或音频');
    }
  }
  if (taskType === 'reference') {
    if (references < 1)
      invalidParams('reference_task_type=reference 至少需要 1 个 reference_* 素材');
  }
}

interface SubmitPlan {
  model: string;
  resolution: string;
  ratio: string;
  duration: number;
  taskType: TaskType;
  payload: Record<string, unknown>;
}

/**
 * 解析条目 params 默认值 + 工具显式传参（显式优先），校验后组装提交体。
 * 未知键（如 params.size）忽略不传——HappyWan 只接受 resolution + ratio，没有像素尺寸参数。
 */
function buildSubmitPlan(ctx: MediaCallContext, params: SubmitInput): SubmitPlan {
  const prompt = params.prompt;
  if (typeof prompt !== 'string' || prompt.trim().length === 0) {
    invalidParams('prompt 不能为空');
  }
  const model = stringParam(ctx.params['model']) ?? ctx.model;
  if (!MODEL_PATTERN.test(model)) {
    invalidParams(`model「${compactText(model, 60)}」格式不合法（可选 happywan / happywan-prime）`);
  }
  const taskTypeRaw = (stringParam(ctx.params['reference_task_type']) ?? 'auto')
    .trim()
    .toLowerCase();
  if (!TASK_TYPES.has(taskTypeRaw)) {
    invalidParams(
      `reference_task_type「${compactText(taskTypeRaw, 40)}」不支持：可选 auto / reference / edit / extend`,
    );
  }
  const taskType = taskTypeRaw as TaskType;

  const resolutionRaw =
    params.resolution !== undefined
      ? params.resolution
      : (stringParam(ctx.params['resolution']) ?? DEFAULT_RESOLUTION);
  const resolution = resolutionRaw.trim().toUpperCase();
  if (!RESOLUTIONS.has(resolution)) {
    invalidParams(
      `resolution「${compactText(resolutionRaw, 40)}」不支持：可选 480P / 720P / 1080P / 4K`,
    );
  }

  const ratioRaw =
    params.ratio !== undefined ? params.ratio : (stringParam(ctx.params['ratio']) ?? DEFAULT_RATIO);
  let ratio = normalizeRatio(ratioRaw);
  if (ratio === null) {
    invalidParams(
      `ratio「${compactText(ratioRaw, 40)}」不支持：可选 adaptive / 21:9 / 16:9 / 4:3 / 1:1 / 3:4 / 9:16（4K 可用 UHD / DCI）`,
    );
  }

  let duration = params.duration ?? numberParam(ctx.params['duration']) ?? DEFAULT_DURATION;
  if (!Number.isInteger(duration) || !(duration === -1 || (duration >= 2 && duration <= 45))) {
    invalidParams(`duration 只能是 -1（智能时长）或 2–45 秒的整数，收到 ${String(duration)}`);
  }

  const audio = boolParam(ctx.params['audio']) ?? true;
  const watermark = boolParam(ctx.params['watermark']) ?? false;
  const returnLastFrame = boolParam(ctx.params['return_last_frame']) ?? false;
  const outputFormatRaw = stringParam(ctx.params['output_format']) ?? 'mp4';
  const outputFormat = outputFormatRaw.trim().toLowerCase();
  if (outputFormat !== 'mp4' && outputFormat !== 'mov') {
    invalidParams(`output_format「${compactText(outputFormatRaw, 40)}」不支持：可选 mp4 / mov`);
  }
  const dynamicRangeRaw = stringParam(ctx.params['dynamic_range']) ?? 'sdr';
  const dynamicRange = dynamicRangeRaw.trim().toLowerCase();
  if (dynamicRange !== 'sdr' && dynamicRange !== 'hdr') {
    invalidParams(`dynamic_range「${compactText(dynamicRangeRaw, 40)}」不支持：可选 sdr / hdr`);
  }
  if (dynamicRange === 'hdr' && resolution !== '4K') {
    invalidParams('dynamic_range=hdr 仅在 resolution=4K 时支持');
  }
  if ((ratio === 'UHD' || ratio === 'DCI') && resolution !== '4K') {
    invalidParams('ratio=UHD / DCI 仅在 resolution=4K 时支持');
  }
  if (resolution === '4K' && !PRIME_MODELS.has(model)) {
    invalidParams(
      `resolution=4K 仅支持 happywan-prime / happywan-prime-us（当前模型 ${model}）；标准版 happywan 请用 480P / 720P / 1080P`,
    );
  }

  // 官方约束：视频编辑必须 ratio=adaptive、duration=-1；视频延长必须 ratio=adaptive。
  // 条目默认值（duration=5 / ratio=adaptive）可能与之一致也可能不一致，这里按任务类型
  // 强制成合法值并记一条日志，避免改条目 params 时踩坑。
  if (taskType === 'edit') {
    if (duration !== -1) {
      host.log.warn('HappyWan 视频编辑任务强制 duration = -1', { from: duration });
      duration = -1;
    }
    if (ratio !== 'adaptive') {
      host.log.warn('HappyWan 视频编辑任务强制 ratio = adaptive', { from: ratio });
      ratio = 'adaptive';
    }
  } else if (taskType === 'extend' && ratio !== 'adaptive') {
    host.log.warn('HappyWan 视频延长任务强制 ratio = adaptive', { from: ratio });
    ratio = 'adaptive';
  }

  const media = resolveMedia(ctx, params);
  validateMedia(media, taskType);

  const payload: Record<string, unknown> = {
    model,
    input: {
      prompt,
      ...(media.length > 0 ? { media } : {}),
    },
    parameters: {
      reference_task_type: taskType,
      resolution,
      ratio,
      duration,
      audio,
      output_format: outputFormat,
      watermark,
      return_last_frame: returnLastFrame,
      ...(dynamicRange === 'hdr' ? { dynamic_range: dynamicRange } : {}),
    },
  };
  return { model, resolution, ratio, duration, taskType, payload };
}

const plugin = definePlugin({
  ready(ctx) {
    instanceConfigs.clear();
    for (const instance of ctx.instances) {
      instanceConfigs.set(instance.instanceId, {
        workspaceId: instance.fields['workspaceId'] ?? '',
        region: instance.fields['region'] ?? '',
      });
    }
  },
  contracts: {
    media: {
      async submitVideo(ctx, params) {
        throwIfAborted(ctx.signal);
        const { baseUrl, apiKey } = resolveCallContext(ctx);
        const plan = buildSubmitPlan(ctx, params);
        throwIfAborted(ctx.signal);
        host.progress({ phase: 'submitting', message: '正在提交 HappyWan 视频任务' });
        // 提交请求不竞速取消：POST 已发出时必须等到 taskId 才能尽力取消远端任务（避免重复计费）。
        const submitted = await callApi(apiKey, `${baseUrl}${SUBMIT_PATH}`, {
          method: 'POST',
          body: JSON.stringify(plan.payload),
          asyncSubmit: true,
        });
        const taskId = submitted.output?.task_id;
        if (typeof taskId !== 'string' || taskId.length === 0) {
          providerError(
            200,
            submitted.code ?? submitted.output?.code,
            submitted.message ?? submitted.output?.message ?? '百炼未返回 task_id',
          );
        }
        if (taskId.length > 256) {
          providerError(200, undefined, '百炼返回的 task_id 过长');
        }
        if (ctx.signal.aborted) {
          // 提交已发出但调用被取消：尽力取消远端任务（仅 PENDING 可取消），随后按取消返回。
          // 取消请求不挂 signal（取消已发生，需让它有机会发出）。
          try {
            await callApi(apiKey, `${baseUrl}${taskPath(taskId)}/cancel`, { method: 'POST' });
          } catch {
            // 取消失败不改变「调用已取消」的结论。
          }
          clearProgress(`${ctx.instanceId}:${taskId}`);
          throw new PluginInvokeError('PROVIDER_UNAVAILABLE', '调用已取消，已尝试取消百炼任务');
        }
        host.log.info('HappyWan 视频任务已提交', {
          taskId,
          model: plan.model,
          taskType: plan.taskType,
          resolution: plan.resolution,
          ratio: plan.ratio,
          duration: plan.duration,
        });
        return { taskId };
      },

      async videoStatus(ctx, handle) {
        throwIfAborted(ctx.signal);
        const { baseUrl, apiKey } = resolveCallContext(ctx);
        const taskId = handle.taskId;
        const polled = await callApi(apiKey, `${baseUrl}${taskPath(taskId)}`, {
          signal: ctx.signal,
        });
        throwIfAborted(ctx.signal);
        const output = polled.output ?? {};
        const raw =
          typeof output.task_status === 'string' ? output.task_status.trim().toUpperCase() : '';
        const progressKey = `${ctx.instanceId}:${taskId}`;
        if (raw.length === 0) {
          // 200 但无 task_status：带错误信息时明确失败，否则当成瞬时异常留给下一次轮询重试
          // （不直接判终态，避免一次空响就放弃已经提交的任务）。
          const reason = compactText(
            polled.message ?? polled.code ?? output.message ?? output.code,
            500,
          );
          if (reason.length > 0) {
            clearProgress(progressKey);
            return { status: 'failed', error: `HappyWan 任务状态响应异常：${reason}` };
          }
          if (lastProgressPhase.get(progressKey) !== 'checking') {
            host.log.warn('HappyWan 任务状态响应为空，稍后重试', { taskId });
          }
          reportProgress(progressKey, 'checking', {
            phase: 'checking',
            message: 'HappyWan 未返回任务状态，稍后重试',
          });
          return { status: 'running' };
        }
        switch (raw) {
          case 'PENDING':
            reportProgress(progressKey, 'queued', {
              phase: 'queued',
              message: 'HappyWan 任务已排队',
            });
            return { status: 'queued' };
          case 'RUNNING':
            reportProgress(progressKey, 'generating', {
              phase: 'generating',
              message: 'HappyWan 正在生成视频',
            });
            return { status: 'running' };
          case 'SUCCEEDED': {
            const videoUrl = output.video_url;
            if (typeof videoUrl !== 'string' || videoUrl.length === 0) {
              clearProgress(progressKey);
              return { status: 'failed', error: 'HappyWan 任务成功但未返回视频地址（video_url）' };
            }
            // 走同一套阶段去重：重复轮询同一任务不再重复上报 downloading。
            reportProgress(progressKey, 'downloading', {
              phase: 'downloading',
              percent: 100,
              message: '视频已生成，正在取回',
            });
            return { status: 'succeeded', videoUrl };
          }
          case 'FAILED': {
            clearProgress(progressKey);
            const reason =
              compactText(output.message ?? output.code ?? polled.message ?? polled.code, 500) ||
              '百炼未说明失败原因';
            return { status: 'failed', error: `HappyWan 任务失败：${reason}` };
          }
          case 'CANCELED':
            clearProgress(progressKey);
            return { status: 'failed', error: 'HappyWan 任务已取消（CANCELED）' };
          case 'UNKNOWN':
            clearProgress(progressKey);
            return {
              status: 'failed',
              error: 'HappyWan 任务不存在或已过期（task_id 查询有效期 24 小时）',
            };
          default:
            clearProgress(progressKey);
            return {
              status: 'failed',
              error: `HappyWan 返回未知任务状态：${compactText(raw, 100)}`,
            };
        }
      },

      async cancelVideo(ctx, handle) {
        throwIfAborted(ctx.signal);
        const { baseUrl, apiKey } = resolveCallContext(ctx);
        const taskId = handle.taskId;
        try {
          await callApi(apiKey, `${baseUrl}${taskPath(taskId)}/cancel`, {
            method: 'POST',
            signal: ctx.signal,
          });
        } catch (error) {
          if (error instanceof PluginInvokeError && /取消/.test(error.message)) throw error;
          // 仅 PENDING 状态可取消：其它状态返回 400 UnsupportedOperation。
          if (
            error instanceof PluginInvokeError &&
            /UnsupportedOperation|PENDING/i.test(error.message)
          ) {
            throw new PluginInvokeError(
              'PROVIDER_UNAVAILABLE',
              '只能取消排队中（PENDING）的 HappyWan 任务（该任务可能已开始生成或已结束）',
            );
          }
          throw error;
        }
        throwIfAborted(ctx.signal);
        clearProgress(`${ctx.instanceId}:${taskId}`);
        host.log.info('HappyWan 任务已取消', { taskId });
      },
    },
  },
});

runPluginRuntime(plugin);
