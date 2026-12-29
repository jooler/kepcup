import type { ImContact } from '@kepcup/chat-store';

/** 与服务端契约一致的备注 / 标签上限（PUT /api/v1/im/contacts/{userId}/meta）。 */
export const CONTACT_REMARK_MAX_LENGTH = 64;
export const CONTACT_TAG_MAX_LENGTH = 20;
export const CONTACT_TAGS_MAX_COUNT = 20;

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
    remark: contact.isSelf ? '' : contact.remark,
    tags: contact.isSelf ? '' : formatContactTagsInput(contact.tags),
  };
}
