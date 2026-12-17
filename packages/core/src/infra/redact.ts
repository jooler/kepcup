/**
 * Secret redaction for persisted structured payloads (run steps, audit
 * details). The payload is serialized so one `redact` pass covers every
 * string field; this was the orchestrator's private helper and is shared with
 * the background loops that persist run steps too (wiki maintenance BR-P09-001,
 * skill authoring — same invariant: nothing reaches runs.db unredacted).
 */
export function redactStepPayload(redact: (text: string) => string, payload: unknown): unknown {
  return JSON.parse(redact(JSON.stringify(payload))) as unknown;
}

const IMAGE_OMITTED_NOTE = '[图片内容已省略：模型输入包含此图片]';

/** 只匹配足够长的 base64 载荷（避免改写文档里的玩具示例）。 */
const EMBEDDED_DATA_URI_RE =
  /data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9=+.-]+)*;base64,[A-Za-z0-9+/=]{128,}/gi;
const EMBEDDED_DATA_URI_PLACEHOLDER = '[内嵌图片已省略]';

/** 把自由文本里的 data:...;base64,... 长串替换为占位（邮件摘要等只读展示文本用）。 */
export function stripEmbeddedDataUris(text: string): string {
  return text.replace(EMBEDDED_DATA_URI_RE, EMBEDDED_DATA_URI_PLACEHOLDER);
}

export interface DeepDataUriSanitizeResult {
  payload: unknown;
  changed: boolean;
}

/** 递归处理 JSON 结构里的所有字符串字段，并报告是否真的有替换发生。 */
export function stripEmbeddedDataUrisDeepWithChange(payload: unknown): DeepDataUriSanitizeResult {
  if (typeof payload === 'string') {
    const next = stripEmbeddedDataUris(payload);
    return { payload: next, changed: next !== payload };
  }
  if (Array.isArray(payload)) {
    let changed = false;
    const result = payload.map((entry) => {
      const step = stripEmbeddedDataUrisDeepWithChange(entry);
      if (step.changed) changed = true;
      return step.payload;
    });
    return { payload: result, changed };
  }
  if (payload !== null && typeof payload === 'object') {
    let changed = false;
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
      const step = stripEmbeddedDataUrisDeepWithChange(value);
      if (step.changed) changed = true;
      result[key] = step.payload;
    }
    return { payload: result, changed };
  }
  return { payload, changed: false };
}

/** 递归处理 JSON 结构里的所有字符串字段（messages.content_json 迁移用）。 */
export function stripEmbeddedDataUrisDeep(payload: unknown): unknown {
  return stripEmbeddedDataUrisDeepWithChange(payload).payload;
}

/** 迁移可选回调：把图片字节落到本地文件，并在占位里保留本地相对地址。 */
export interface StripImageOptions {
  persistImage?: (image: {
    mimeType?: string;
    base64: string;
  }) => { localPath?: string } | undefined;
}

function omittedImage(
  mimeType: unknown,
  base64: string,
  options?: StripImageOptions,
): Record<string, unknown> {
  let localPath: string | undefined;
  if (base64.length > 0 && options?.persistImage !== undefined) {
    // 落盘失败必须向上抛：迁移据此跳过整行而不是丢掉图片字节后提交。
    localPath = options.persistImage({
      ...(typeof mimeType === 'string' && mimeType.length > 0 ? { mimeType } : {}),
      base64,
    })?.localPath;
  }
  return {
    type: 'image',
    ...(typeof mimeType === 'string' && mimeType.length > 0 ? { mimeType } : {}),
    approxBytes: Math.round((base64.length * 3) / 4),
    ...(localPath !== undefined
      ? { localPath, note: `[图片内容已省略：本地文件 ${localPath}]` }
      : { note: IMAGE_OMITTED_NOTE }),
  };
}

function dataUriImage(url: string): { mimeType?: string; base64: string } | null {
  const match = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/is.exec(url);
  if (match === null) return null;
  return {
    ...(match[1] !== undefined ? { mimeType: match[1] } : {}),
    base64: match[2] ?? '',
  };
}

/**
 * 把请求 payload 中的图片内容块替换为占位（run_steps.request 不落 base64，
 * docs/design/20-conversation-media.md）。「模型看到什么」仍完整：有占位即
 * 看到了图，mime 与体量保留。response loop 与 subagent 子 run 的步骤持久化共用。
 *
 * 不同 provider 的请求体形状不同：pi 内部是 `{type:'image', data}`，OpenAI
 * Chat Completions 是 `{type:'image_url', image_url:{url:'data:...'}}`，
 * Anthropic 是 `{type:'image', source:{type:'base64', data}}`，Google 是
 * `inlineData`。每种都要脱敏，否则 base64 会随每一轮 request 累积落库。
 */
export function stripImageBlocks(payload: unknown, options?: StripImageOptions): unknown {
  if (Array.isArray(payload)) return payload.map((entry) => stripImageBlocks(entry, options));
  if (payload === null || typeof payload !== 'object') return payload;
  const record = payload as Record<string, unknown>;
  const type = record['type'];
  if (type === 'image') {
    if (typeof record['data'] === 'string' || typeof record['base64'] === 'string') {
      const data =
        typeof record['data'] === 'string'
          ? record['data']
          : typeof record['base64'] === 'string'
            ? record['base64']
            : '';
      return omittedImage(record['mimeType'], data, options);
    }
    const source = record['source'];
    if (source !== null && typeof source === 'object' && !Array.isArray(source)) {
      const sourceRecord = source as Record<string, unknown>;
      if (sourceRecord['type'] === 'base64' && typeof sourceRecord['data'] === 'string') {
        return omittedImage(sourceRecord['media_type'], sourceRecord['data'], options);
      }
    }
  }
  if (type === 'image_url' || type === 'input_image') {
    const url =
      typeof record['image_url'] === 'string'
        ? record['image_url']
        : record['image_url'] !== null &&
            typeof record['image_url'] === 'object' &&
            !Array.isArray(record['image_url']) &&
            typeof (record['image_url'] as Record<string, unknown>)['url'] === 'string'
          ? ((record['image_url'] as Record<string, unknown>)['url'] as string)
          : typeof record['url'] === 'string'
            ? record['url']
            : null;
    const parsed = url === null ? null : dataUriImage(url);
    if (parsed !== null) return omittedImage(parsed.mimeType, parsed.base64, options);
  }
  for (const key of ['inlineData', 'inline_data']) {
    const inline = record[key];
    if (inline === null || typeof inline !== 'object' || Array.isArray(inline)) continue;
    const inlineRecord = inline as Record<string, unknown>;
    const data = inlineRecord['data'];
    if (typeof data === 'string') {
      return omittedImage(inlineRecord['mimeType'] ?? inlineRecord['mime_type'], data, options);
    }
  }
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    result[key] = stripImageBlocks(value, options);
  }
  return result;
}
