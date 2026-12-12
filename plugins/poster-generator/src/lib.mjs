/**
 * 纯函数：参数归一化 / 校验、错误文案、图片类型识别。
 *
 * 这一层不联网、不读写文件，单测直接覆盖；MCP server 与 API 客户端共用。
 */

/** 可预期的业务错误：message 会原样展示给 Bot / 用户。 */
export class ToolError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
  }
}

/** @param {unknown} value */
export function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 截断到 max 个字符（按 Unicode 码点，避免把代理对切成半个字符）。 */
export function clampText(value, max) {
  const chars = [...text(value)];
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('');
}

/** poster_generator 登录邮箱：trim + 小写；只做基础格式校验，细节交给服务端。 */
export function normalizeEmail(value) {
  const email = text(value).toLowerCase();
  if (email === '' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ToolError('EMAIL_INVALID', '登录邮箱格式不正确，请检查后再试。');
  }
  return email;
}

/** 已配置但格式不对时返回空串（启动不失败，用到时再提示）。 */
export function configuredEmail(value) {
  const email = text(value).toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : '';
}

/** @param {string} email */
export function maskEmail(email) {
  const raw = text(email);
  const at = raw.indexOf('@');
  if (at <= 0) return raw;
  const local = raw.slice(0, at);
  const domain = raw.slice(at);
  return `${local.slice(0, Math.min(2, local.length))}***${domain}`;
}

/**
 * 不验签地读取 JWT 的 `exp`（毫秒）；不是 JWT / 没有 exp 时返回 null。
 * poster_generator 的 `pg_session` 是 HS256 JWT（7 天），本地用它提前提示过期。
 * @param {string} token
 */
export function jwtExpiryMs(token) {
  const parts = text(token).split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof payload?.exp === 'number' && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
}

/** poster_generator 的尺寸预设（与 `SIZE_PRESETS` 单一来源一致）。 */
export const SIZE_PRESETS = [
  {
    key: 'xhs-vertical',
    label: '竖版 3:4',
    width: 1080,
    height: 1440,
    usage: '小红书 / 竖版海报（默认）',
  },
  {
    key: 'xhs-note',
    label: '小红书笔记 3:4',
    width: 1242,
    height: 1660,
    usage: '小红书笔记长图',
  },
  {
    key: 'square-1080',
    label: '方形 1:1',
    width: 1080,
    height: 1080,
    usage: '方形海报 / 朋友圈',
  },
  {
    key: 'video-cover',
    label: '视频封面 16:9',
    width: 1920,
    height: 1080,
    usage: 'B 站 / 视频封面',
  },
  {
    key: 'classic-4-3',
    label: '横版 4:3',
    width: 1200,
    height: 900,
    usage: '文章封面 / 发布页',
  },
  {
    key: 'wechat-cover',
    label: '微信封面 900×383',
    width: 900,
    height: 383,
    usage: '公众号头图',
  },
];

const PRESET_ALIASES = new Map([
  ['xhs-vertical', 'xhs-vertical'],
  ['3:4', 'xhs-vertical'],
  ['3：4', 'xhs-vertical'],
  ['竖版', 'xhs-vertical'],
  ['竖图', 'xhs-vertical'],
  ['小红书', 'xhs-vertical'],
  ['xiaohongshu', 'xhs-vertical'],
  ['xhs-note', 'xhs-note'],
  ['小红书笔记', 'xhs-note'],
  ['笔记', 'xhs-note'],
  ['square-1080', 'square-1080'],
  ['1:1', 'square-1080'],
  ['1：1', 'square-1080'],
  ['方形', 'square-1080'],
  ['正方形', 'square-1080'],
  ['方图', 'square-1080'],
  ['video-cover', 'video-cover'],
  ['16:9', 'video-cover'],
  ['16：9', 'video-cover'],
  ['视频封面', 'video-cover'],
  ['视频横版', 'video-cover'],
  ['b站', 'video-cover'],
  ['bilibili', 'video-cover'],
  ['classic-4-3', 'classic-4-3'],
  ['4:3', 'classic-4-3'],
  ['4：3', 'classic-4-3'],
  ['横版', 'classic-4-3'],
  ['文章封面', 'classic-4-3'],
  ['wechat-cover', 'wechat-cover'],
  ['微信封面', 'wechat-cover'],
  ['公众号', 'wechat-cover'],
  ['公众号头图', 'wechat-cover'],
]);

/** 尺寸预设归一化：接受 key / 比例 / 常见中文说法；缺省 xhs-vertical。 */
export function normalizeSizePreset(value) {
  const raw = text(value);
  if (raw === '') return 'xhs-vertical';
  const key = PRESET_ALIASES.get(raw.toLowerCase());
  if (key === undefined) {
    throw new ToolError(
      'SIZE_PRESET_INVALID',
      `不支持的尺寸「${raw}」。可用：xhs-vertical（1080×1440，默认）、xhs-note（1242×1660）、` +
        'square-1080（1080×1080）、video-cover（1920×1080）、classic-4-3（1200×900）、wechat-cover（900×383）。',
    );
  }
  return key;
}

/** @param {string} key */
export function sizePresetInfo(key) {
  return SIZE_PRESETS.find((item) => item.key === key) ?? SIZE_PRESETS[0];
}

/** 与 poster_generator AI / 导出接口的上限一致。 */
export const TITLE_MAX = 120;
export const CONTENT_MAX = 50_000;
export const REQUIREMENT_MAX = 1000;
export const STYLE_MAX = 60;
export const PURPOSE_MAX = 60;
/** 参考图上传上限（服务端 MAX_REFERENCE_BYTES）。 */
export const REFERENCE_MAX_BYTES = 4 * 1024 * 1024;
/** 参考图支持的类型（服务端 detectImage 只收 jpg/png/webp）。 */
export const REFERENCE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

/**
 * 生成参数校验。字段长度与服务端一致；但 `requirement`（服务端 instruction）
 * 在本插件里**强制必填**，用于保证 Bot 先与用户确认画面要求（服务端本身可选）。
 * @param {{
 *   title?: unknown, theme?: unknown,
 *   content?: unknown, copy?: unknown,
 *   requirement?: unknown, instruction?: unknown,
 *   style?: unknown,
 *   size_preset?: unknown, sizePreset?: unknown, ratio?: unknown,
 *   purpose?: unknown,
 *   reference_image?: unknown, referenceImage?: unknown,
 * }} input
 */
export function validateGenerationInput(input) {
  const rawTitle = text(input.title) || text(input.theme);
  const rawContent = text(input.content) || text(input.copy);
  const rawRequirement = text(input.requirement) || text(input.instruction);
  const rawStyle = text(input.style);
  const rawPurpose = text(input.purpose);
  let title = clampText(rawTitle, TITLE_MAX);
  // 服务端按 UTF-16 length 校验 theme：emoji 标题要按 120 个 UTF-16 单元截断。
  if (title.length > TITLE_MAX) {
    title = title.slice(0, TITLE_MAX);
    if (/[\uD800-\uDBFF]$/.test(title)) title = title.slice(0, -1);
  }
  const content = clampText(rawContent, CONTENT_MAX);
  const requirement = clampText(rawRequirement, REQUIREMENT_MAX);
  const style = clampText(rawStyle, STYLE_MAX);
  const purpose = clampText(rawPurpose, PURPOSE_MAX) || '发布封面';
  const sizePreset = normalizeSizePreset(
    text(input.size_preset) || text(input.sizePreset) || text(input.ratio),
  );
  const referenceImage = text(input.reference_image) || text(input.referenceImage);

  if (title === '') {
    throw new ToolError(
      'TITLE_MISSING',
      '缺少海报主题 / 主标题：请先问用户「这张海报的标题 / 主题是什么？」，再调用 generate_poster。',
    );
  }
  if (requirement === '') {
    throw new ToolError(
      'REQUIREMENT_MISSING',
      '缺少补充要求：请先问用户想要的风格、必须出现的文字 / 信息、装饰元素或配色；' +
        '用户没有想法时，给 2–3 个具体风格选项让其选择。',
    );
  }
  const warnings = [];
  if (rawTitle.length > TITLE_MAX) {
    warnings.push(`标题超过服务端 ${TITLE_MAX} 个字符（UTF-16）上限，已截断。`);
  }
  if ([...rawContent].length > CONTENT_MAX) warnings.push(`文案超过 ${CONTENT_MAX} 字，已截断。`);
  if ([...rawRequirement].length > REQUIREMENT_MAX) {
    warnings.push(`补充要求超过 ${REQUIREMENT_MAX} 字，已截断。`);
  }
  if ([...rawStyle].length > STYLE_MAX) warnings.push(`风格超过 ${STYLE_MAX} 字，已截断。`);
  if ([...rawPurpose].length > PURPOSE_MAX) warnings.push(`用途超过 ${PURPOSE_MAX} 字，已截断。`);

  return {
    title,
    content,
    requirement,
    style,
    sizePreset,
    purpose,
    referenceImage,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/** 供 `get_poster_context` 返回：Bot 与用户沟通时需要覆盖的字段。 */
export const FIELD_GUIDE = [
  {
    key: 'title',
    title: '海报主题 / 主标题（title）',
    required: true,
    type: 'string',
    maxLength: TITLE_MAX,
    description:
      '海报的主题，也是画面上的主标题（服务端 theme 字段）。必填；建议 30 字以内更利于排版。' +
      '问用户：「这张海报的标题 / 主题是什么？」',
  },
  {
    key: 'content',
    title: '文案 / 正文（content）',
    required: false,
    type: 'string',
    maxLength: CONTENT_MAX,
    description:
      '要放进海报的文案、文章正文或要点（服务端 copy 字段）。可选；用户有现成文章 / 产品介绍时直接贴入，' +
      '没有就让用户用 3–5 句话说明受众、核心信息与卖点。',
  },
  {
    key: 'requirement',
    title: '补充要求（requirement）',
    required: true,
    type: 'string',
    maxLength: REQUIREMENT_MAX,
    description:
      '对画面的补充要求（服务端 instruction 字段）：必须出现的文字 / 信息、装饰元素、配色、氛围、禁忌。' +
      '必填；用户没有想法时给 2–3 个具体方向。不要要求真实品牌 logo、明星肖像或大段文字。',
  },
  {
    key: 'style',
    title: '风格（style）',
    required: false,
    type: 'string',
    maxLength: STYLE_MAX,
    description:
      '可选的风格关键词，服务端会按它选择设计方向。可用方向：报刊编辑、瑞士网格、暗色信号、手写人文、' +
      '高饱和波普、节庆红金、清新自然、极简单色、数据图谱、孔版拼贴；也可以写「清新校园」「科技极简」等。',
  },
  {
    key: 'size_preset',
    title: '尺寸 / 比例（size_preset）',
    required: false,
    type: 'string',
    enum: SIZE_PRESETS.map((item) => item.key),
    default: 'xhs-vertical',
    description:
      '按发布渠道选择：xhs-vertical 竖版 1080×1440（默认）、xhs-note 小红书笔记 1242×1660、' +
      'square-1080 方形 1080×1080、video-cover 视频封面 1920×1080、classic-4-3 横版 1200×900、' +
      'wechat-cover 公众号头图 900×383。问用户「准备发在哪里？」再决定。',
  },
  {
    key: 'purpose',
    title: '用途（purpose）',
    required: false,
    type: 'string',
    maxLength: PURPOSE_MAX,
    default: '发布封面',
    description: '可选：文章封面 / 视频封面 / 活动海报 / 产品宣传等；会影响版式与信息密度。',
  },
  {
    key: 'reference_image',
    title: '参考图（reference_image）',
    required: false,
    type: 'string',
    description:
      '可选：本机图片绝对路径（png / jpg / webp，≤4MB）。插件会先上传到用户的海报账号，作为 AI 的视觉参考。' +
      '用户提供了参考图时传入；没有就不要猜路径。',
  },
];

/** 海报服务错误码 → 可操作中文。 */
const AUTH_ERROR_TEXT = {
  invalid_email: '登录邮箱格式不正确，请检查实例里的登录邮箱。',
  invalid_credentials: '邮箱或密码不正确，请到插件管理界面更新密码后重新登录。',
  rate_limited: '登录失败次数过多，请等待几分钟后重试。',
  account_disabled: '该海报账号已被停用，请联系海报服务管理员。',
  unauthorized: '登录已失效，请到插件管理界面重新登录后再试。',
};

const AI_ERROR_TEXT = {
  bad_request: '生成参数不合法：主题不能为空、主题 ≤120 字、尺寸必须是受支持的预设。',
  bad_size: '不支持的尺寸预设。',
  bad_reference: '参考图不存在或不属于当前账号，请重新选择。',
  too_large: '参考图超过 4MB，请压缩后再试。',
  unsupported_type: '参考图只支持 png / jpg / webp。',
  quota_exceeded: '今日 AI 生成次数已达上限（20 次）；配额按 UTC 日界重置后重试。',
  model_busy: '生成服务繁忙（模型并发已满），请稍后重试。',
  model_gate_unavailable: '生成服务的并发控制暂不可用，请稍后重试。',
  llm_not_configured: '海报服务的 AI 生成能力暂未配置，请稍后再试。',
  generation_invalid: 'AI 生成的封面未通过校验：请精简或调整补充要求后重试。',
  generation_provider_failed: 'AI 模型服务暂时不可用或响应超时，请稍后重试。',
  generation_failed: 'AI 生成失败，请调整补充要求后重试。',
  render_failed: '海报渲染失败，请重试。',
  render_busy: '海报渲染繁忙，请稍后重试。',
  generation_missing: 'AI 生成内容缺失，请重试。',
  invalid_params: '生成参数异常，请检查主题、文案与补充要求后重试。',
  consumer_error: '生成任务异常结束，请重新生成。',
  unauthorized: AUTH_ERROR_TEXT.unauthorized,
};

const EXPORT_ERROR_TEXT = {
  bad_request: '导出参数不合法。',
  html_too_large: '生成的设计稿超过 64KB，无法导出。',
  invalid_html: '生成的设计稿未通过校验，无法导出；请精简或调整补充要求后重试。',
  not_found: '导出任务不存在或已过期。',
  quota_exceeded: '今日图片导出次数已达上限（20 次）；配额按 UTC 日界重置后重试。',
  unauthorized: AUTH_ERROR_TEXT.unauthorized,
};

/**
 * 海报服务 HTTP 错误 → ToolError。
 * @param {number} status
 * @param {string} code 响应体 `{error}`
 * @param {'auth' | 'ai' | 'export' | 'api'} context
 */
export function posterError(status, code, context = 'api') {
  if (context === 'auth') {
    const mapped = AUTH_ERROR_TEXT[code];
    if (mapped !== undefined) return new ToolError(`LOGIN_${code.toUpperCase()}`, mapped);
  } else if (context === 'ai') {
    const mapped = AI_ERROR_TEXT[code];
    if (mapped !== undefined) return new ToolError(`AI_${code.toUpperCase()}`, mapped);
  } else if (context === 'export') {
    const mapped = EXPORT_ERROR_TEXT[code];
    if (mapped !== undefined) return new ToolError(`EXPORT_${code.toUpperCase()}`, mapped);
  }
  if (status === 401) return new ToolError('AUTH', AUTH_ERROR_TEXT.unauthorized);
  if (status === 403) {
    return new ToolError('POSTER_FORBIDDEN', '海报服务拒绝了本次请求（权限不足）。');
  }
  if (status === 404) return new ToolError('POSTER_NOT_FOUND', '海报服务没有找到请求的资源。');
  if (status === 413) {
    return new ToolError('REFERENCE_TOO_LARGE', '参考图超过 4MB，请压缩后再试。');
  }
  if (status === 415) {
    return new ToolError('REFERENCE_TYPE', '参考图只支持 png / jpg / webp。');
  }
  if (status === 429) {
    return new ToolError('POSTER_RATE_LIMITED', '海报服务请求过于频繁，请稍后重试。');
  }
  if (status === 503) {
    return new ToolError('POSTER_UNAVAILABLE', '海报服务暂时不可用，请稍后重试。');
  }
  return new ToolError(
    'POSTER_HTTP',
    `海报服务请求失败（HTTP ${status}${code === '' ? '' : `，${code}`}），请稍后重试。`,
  );
}

/** SSE `stage: failed` 的 error 可能是稳定码，也可能是服务端兜底中文。 */
export function generationError(code) {
  const raw = text(code);
  if (raw === '') return new ToolError('AI_FAILED', 'AI 生成失败，请稍后重试。');
  const known = AI_ERROR_TEXT[raw];
  if (known !== undefined) return new ToolError(`AI_${raw.toUpperCase()}`, known);
  return new ToolError('AI_FAILED', `AI 生成失败：${raw}`);
}

/** 文件名字符串只保留安全字符（jobId 来自本地生成，仍按不可信处理）。 */
export function safeFileStem(value) {
  const raw = text(value)
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[.-]+|[.-]+$/g, '');
  return raw === '' ? 'poster' : raw.slice(0, 120);
}

/** 本地时间戳（用于文件名的可读部分）。 */
export function fileTimestamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/**
 * 按文件头识别图片格式；只接受海报服务会返回 / 参考图会接受的位图。
 * @param {Uint8Array | Buffer} bytes
 * @returns {'png' | 'jpg' | 'webp' | 'gif' | null}
 */
export function sniffImageExtension(bytes) {
  if (bytes.length < 12) return null;
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'png';
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'webp';
  }
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'gif';
  }
  return null;
}

/** @param {string} ext */
export function mimeForExtension(ext) {
  if (ext === 'jpg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  return 'image/png';
}

/** 生成 / 导出阶段 → 进度描述。 */
export function stageLabel(stage) {
  if (stage === 'queued') return '排队中';
  if (stage === 'searching') return '正在检索参考信息';
  if (stage === 'generating') return 'AI 正在设计';
  if (stage === 'validating') return '正在校验设计稿';
  if (stage === 'rendering') return '正在渲染图片';
  if (stage === 'downloading') return '正在下载图片';
  if (stage === 'saved') return '已完成';
  if (stage === 'failed') return '失败';
  if (stage === 'cancelled') return '已取消';
  return stage || '未知状态';
}
