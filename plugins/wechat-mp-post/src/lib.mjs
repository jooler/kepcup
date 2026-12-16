/**
 * 微信公众号投稿插件的共用常量、错误类型与微信错误码解释。
 *
 * 这里不记录、不拼接任何 AppSecret 或 access_token：错误消息只含错误码、说明与
 * 可安全展示的提示（例如 40164 返回的出口 IP）。
 */

/** 官方限制（见 API.md / DESIGN.md 引用）：草稿 add 字段长度与正文上限。 */
export const TITLE_MAX = 32;
export const AUTHOR_MAX = 16;
export const DIGEST_MAX = 120;
export const CONTENT_MAX_CHARS = 20_000;
export const CONTENT_MAX_BYTES = 1024 * 1024;

/** 正文图片（media/uploadimg）：仅 jpg/png，小于 1MB。 */
export const CONTENT_IMAGE_MAX_BYTES = 1024 * 1024;
export const CONTENT_IMAGE_MIMES = new Set(['image/jpeg', 'image/png']);

/** 封面永久素材（material/add_material?type=image）：bmp/png/jpeg/jpg/gif，10MB。 */
export const COVER_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const COVER_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/bmp',
]);

export const DRAFT_BATCH_COUNT_MAX = 20;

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

/** 把任意输入归一成去掉首尾空白的字符串（undefined / null → ''）。 */
export function text(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.trim();
  return String(value).trim();
}

/** 保留完整空白（正文 / HTML 用，不做 trim）。 */
export function rawText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  return String(value);
}

/**
 * AppID 脱敏：保留前 4 位与后 4 位（短 ID 保留前 2 后 2）。
 * @param {string} appId
 */
export function maskAppId(appId) {
  const value = text(appId);
  if (value === '') return '（未配置）';
  if (value.length <= 4) return '****';
  if (value.length <= 8) return `${value.slice(0, 2)}****${value.slice(-2)}`;
  return `${value.slice(0, 4)}****${value.slice(-4)}`;
}

/**
 * 把一串文本里出现的敏感值替换成 [REDACTED]（用于给 Bot / 用户的错误消息兜底）。
 * @param {string} message
 * @param {readonly string[]} secrets
 */
export function redactSecrets(message, secrets) {
  let output = String(message ?? '');
  for (const secret of secrets) {
    const value = text(secret);
    if (value.length < 4) continue;
    output = output.split(value).join('[REDACTED]');
  }
  return output;
}

/**
 * 从 40164 的 errmsg 中提取微信看到的调用方 IP，便于用户直接去白名单里添加。
 * 官方示例：`invalid ip 8.149.XXX.108 ipv6 ::ffff:8.149.XXX.108, not in whitelist`
 * @param {string} errmsg
 */
export function extractWhitelistIp(errmsg) {
  const value = String(errmsg ?? '');
  // 优先取 ipv4（含 IPv4-mapped IPv6 中 ::ffff: 后的地址）。
  const v4 = value.match(/(\d{1,3}(?:\.\d{1,3}){3})/);
  if (v4) return v4[1];
  const v6 = value.match(/\b((?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{1,4})\b/);
  if (v6) return v6[1];
  return '';
}

/**
 * 微信全局错误码 → 可执行的用户 / Bot 指引。
 * @param {number | string} errcode
 * @param {string} [errmsg]
 * @returns {{ message: string, ip?: string, hint?: string }}
 */
export function describeWechatError(errcode, errmsg = '') {
  const code = Number(errcode);
  const detail = text(errmsg);
  switch (code) {
    case 40164: {
      const ip = extractWhitelistIp(detail);
      const ipPart = ip === '' ? '' : `（当前出口 IP：${ip}）`;
      return {
        ...(ip === '' ? {} : { ip }),
        hint: 'IP_WHITELIST',
        message:
          `调用接口的 IP 不在公众号白名单中${ipPart}。请公众号管理员登录微信公众平台 → 设置与开发 → 基本配置（或「开发接口管理」）→ IP 白名单，添加该 IP 并保存（通常几分钟内生效）。` +
          '如果本机使用 VPN / 代理，出口 IP 会变化，需要把新的出口 IP 也加入白名单。',
      };
    }
    case 40001:
      return {
        message:
          'access_token 无效（40001），自动刷新后仍失败。请核对条目里的 AppID / AppSecret 是否为当前公众号的凭据。',
      };
    case 40014:
      return { message: 'access_token 不合法（40014），自动刷新后仍失败。请检查 AppID / AppSecret。' };
    case 42001:
      return { message: 'access_token 已过期（42001），自动刷新后仍失败，请稍后重试。' };
    case 42007:
      return { message: 'access_token 已失效（42007），请稍后重试。' };
    case 40013:
      return { message: 'AppID 无效（40013）。请检查条目里的 AppID 是否正确、以 wx 开头且没有多余字符。' };
    case 40125:
      return { message: 'AppSecret 无效（40125）。请到微信公众平台核对或重置 AppSecret，再更新条目。' };
    case 40243:
      return { message: 'AppSecret 已被冻结（40243）。请到微信公众平台解冻 AppSecret 后再试。' };
    case 48001:
      return {
        message:
          '当前公众号没有该接口权限（48001）。发布接口自 2025 年 7 月起仅认证公众号 / 服务号可调用：个人主体、未认证企业等账号仍可创建草稿，但无法通过接口发布。请到微信公众平台 → 开发接口管理查看接口权限。',
      };
    case 45009:
      return { message: '接口调用次数超过每日上限（45009）。请稍后再试，或到微信公众平台查看调用额度。' };
    case 45011:
      return { message: '接口调用太频繁（45011），请稍候（约 1 分钟）再试。' };
    case 40009:
      return {
        message:
          '图片大小超过微信限制（40009）。正文图片必须小于 1MB；封面永久素材图片需不超过 10MB。请压缩图片后重试。',
      };
    case 40005:
      return {
        message:
          '图片格式不符合微信要求（40005）。正文图片仅支持 jpg/png，封面永久素材支持 jpg/png/bmp/gif。',
      };
    case 40007:
      return { message: 'media_id 无效（40007）。请确认草稿或封面素材 ID 属于当前公众号且仍然有效。' };
    case 45166:
      return {
        message:
          '正文内容无效（45166）。请检查 HTML 是否超过 2 万字符或 1MB，或包含微信不支持的内容。',
      };
    case 41039:
      return { message: '原文链接 content_source_url 无效（41039）。' };
    case 40114:
      return { message: '草稿文章序号 index 无效（40114）。' };
    case 53503:
      return { message: '草稿未通过发布检查（53503）。请到公众号后台草稿箱查看并补全信息后再发布。' };
    case 53504:
      return { message: '该草稿需前往公众平台官网使用（53504），无法通过接口发布。' };
    case 53505:
      return { message: '请先到公众平台官网手动保存草稿成功后再发表（53505）。' };
    case -1:
      return { message: '微信服务器繁忙（-1），请稍后重试。' };
    default: {
      const suffix = detail === '' ? '' : `：${detail}`;
      return { message: `微信接口返回错误（errcode ${code}${suffix}）。` };
    }
  }
}

/**
 * 发布状态码（freepublish/get 的 publish_status）→ 说明。
 * @param {number} status
 */
export function describePublishStatus(status) {
  switch (Number(status)) {
    case 0:
      return { label: '发布成功', state: 'success', message: '发布成功，已生成正式文章链接。' };
    case 1:
      return { label: '发布中', state: 'pending', message: '发布任务处理中，请稍后再查询。' };
    case 2:
      return { label: '原创声明失败', state: 'failed', message: '原创声明失败，请查看 fail_idx 对应文章并调整内容。' };
    case 3:
      return { label: '常规失败', state: 'failed', message: '发布失败（常规失败），请到公众号后台查看原因。' };
    case 4:
      return { label: '平台审核不通过', state: 'failed', message: '平台审核不通过，请查看 fail_idx 对应文章并修改内容。' };
    case 5:
      return { label: '成功后已删除', state: 'deleted', message: '文章曾发布成功，之后已被用户删除。' };
    case 6:
      return { label: '成功后系统封禁', state: 'banned', message: '文章曾发布成功，之后被系统封禁。' };
    default:
      return { label: `未知状态（${String(status)}）`, state: 'unknown', message: '未知发布状态。' };
  }
}
