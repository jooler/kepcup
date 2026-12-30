import type { ImContact } from '@kepcup/chat-store';

/** 与服务端契约一致的备注 / 标签上限（PUT /api/v1/im/contacts/{userId}/meta）。 */
export const CONTACT_REMARK_MAX_LENGTH = 64;
export const CONTACT_TAG_MAX_LENGTH = 20;
export const CONTACT_TAGS_MAX_COUNT = 20;
/** 备注头像 data URL 上限（base64 解码后字节数，与服务端 128 KiB 一致）。 */
export const CONTACT_REMARK_AVATAR_MAX_BYTES = 128 * 1024;

const REMARK_AVATAR_PREFIXES = [
  'data:image/png;base64,',
  'data:image/jpeg;base64,',
  'data:image/webp;base64,',
] as const;

function base64Value(char: string): number {
  if (char >= 'A' && char <= 'Z') return char.charCodeAt(0) - 65;
  if (char >= 'a' && char <= 'z') return char.charCodeAt(0) - 97 + 26;
  if (char >= '0' && char <= '9') return char.charCodeAt(0) - 48 + 52;
  if (char === '+') return 62;
  if (char === '/') return 63;
  return -1;
}

/**
 * 严格 base64 校验（与服务端 `base64.StdEncoding.Strict()` 同口径：仅标准字母表、
 * 长度 4 的倍数、`=` 只能出现在末尾 1–2 个且未用位必须为 0）。返回解码后字节数，
 * 不合法返回 null。
 */
export function remarkAvatarBase64DecodedBytes(payload: string): number | null {
  if (payload.length === 0 || payload.length % 4 !== 0) return null;
  let padding = 0;
  if (payload.endsWith('==')) padding = 2;
  else if (payload.endsWith('=')) padding = 1;
  const dataLength = payload.length - padding;
  if (dataLength === 0) return null;
  for (let index = 0; index < dataLength; index += 1) {
    if (base64Value(payload[index]!) < 0) return null;
  }
  if (padding > 0) {
    const last = base64Value(payload[dataLength - 1]!);
    const mask = padding === 2 ? 0x0f : 0x03;
    if ((last & mask) !== 0) return null;
  }
  return (payload.length / 4) * 3 - padding;
}

/** 备注头像 data URL 是否合法（png / jpeg / webp，严格 base64，解码后 1–128 KiB）。 */
export function isValidRemarkAvatarDataUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  const prefix = REMARK_AVATAR_PREFIXES.find((item) => value.startsWith(item));
  if (prefix === undefined) return false;
  const bytes = remarkAvatarBase64DecodedBytes(value.slice(prefix.length));
  return bytes !== null && bytes >= 1 && bytes <= CONTACT_REMARK_AVATAR_MAX_BYTES;
}

/**
 * 联系人头像显示值：备注头像（仅自己可见，自己条目忽略）优先，其次对方公开头像，
 * 最后回落调用方给的兜底值（如会话成员快照里的头像）；空串 / null 视为无。
 */
export function contactAvatarUrl(
  contact: Pick<ImContact, 'avatarUrl' | 'remarkAvatar' | 'isSelf'> | null | undefined,
  fallback: string | null | undefined = null,
): string | null {
  const remarkAvatar =
    contact !== null && contact !== undefined && contact.isSelf !== true
      ? contact.remarkAvatar
      : null;
  if (typeof remarkAvatar === 'string' && remarkAvatar.trim().length > 0) return remarkAvatar;
  const publicAvatar = contact?.avatarUrl;
  if (typeof publicAvatar === 'string' && publicAvatar.trim().length > 0) return publicAvatar;
  if (typeof fallback === 'string' && fallback.trim().length > 0) return fallback;
  return null;
}

export type ContactTagParseError = 'tooLong' | 'tooMany';

export interface ContactTagsParseResult {
  tags: string[];
  error: ContactTagParseError | null;
}

/**
 * 标签输入文本 → 标签数组：按逗号 / 顿号 / 换行拆分、trim、去重；
 * 单项超 20 字（码点）或总数超 20 个返回错误（不提交，提示用户）。
 */
export function parseContactTagsInput(raw: string): ContactTagsParseResult {
  const pieces = raw
    .split(/[,，、\n]/)
    .map((piece) => piece.trim())
    .filter((piece) => piece.length > 0);
  const tags: string[] = [];
  for (const piece of pieces) {
    if (Array.from(piece).length > CONTACT_TAG_MAX_LENGTH) {
      return { tags: [], error: 'tooLong' };
    }
    if (!tags.includes(piece)) tags.push(piece);
  }
  if (tags.length > CONTACT_TAGS_MAX_COUNT) return { tags: [], error: 'tooMany' };
  return { tags, error: null };
}

/** 标签数组 → 编辑框文本（用中文逗号分隔，便于用户阅读 / 继续编辑）。 */
export function formatContactTagsInput(tags: readonly string[]): string {
  return tags.join('，');
}

export type ContactRemarkParseError = 'tooLong';

export interface ContactRemarkParseResult {
  remark: string;
  error: ContactRemarkParseError | null;
}

/**
 * 备注输入 → 服务端备注：trim，按码点（Array.from）计长度，超过 64 字报错
 * （与服务端 trim 后 ≤64 字符一致；HTML maxlength 按 UTF-16 计数，emoji 会少算一半）。
 */
export function parseContactRemarkInput(raw: string): ContactRemarkParseResult {
  const remark = normalizeContactRemarkInput(raw);
  if (Array.from(remark).length > CONTACT_REMARK_MAX_LENGTH) {
    return { remark, error: 'tooLong' };
  }
  return { remark, error: null };
}

/**
 * 保存时的标签取值：输入框文本没改过就保留服务端原标签（标签本身可能含逗号，重新
 * 拆分再保存会把它拆成两个）；改过才按逗号 / 顿号 / 换行重新解析。
 */
export function resolveContactTagsDraft(
  draft: string,
  baselineDraft: string,
  baselineTags: readonly string[],
): ContactTagsParseResult {
  if (draft === baselineDraft) return { tags: [...baselineTags], error: null };
  return parseContactTagsInput(draft);
}

/** 联系人在通讯录里的显示名：备注名优先（当前用户的别称），否则对方显示名。 */
export function contactDisplayName(contact: {
  remark?: string;
  displayName?: string;
  userId?: string;
}): string {
  const remark = (contact.remark ?? '').trim();
  if (remark.length > 0) return remark;
  const name = (contact.displayName ?? '').trim();
  if (name.length > 0) return name;
  return contact.userId ?? '';
}

/** 备注名输入 trim（空串表示清除备注）。 */
export function normalizeContactRemarkInput(raw: string): string {
  return raw.trim();
}

/** 默认的备注 / 标签草稿（编辑页打开时初始化）。 */
export function contactMetaDraftOf(contact: ImContact): { remark: string; tags: string } {
  return {
    remark: contact.isSelf ? '' : (contact.remark ?? ''),
    tags: contact.isSelf ? '' : formatContactTagsInput(contact.tags ?? []),
  };
}
