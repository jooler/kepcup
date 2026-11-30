import {
  TEAM_MEMBER_ANNOTATION_LIMITS,
  type TeamMember,
  type TeamMemberAnnotation,
} from '@kepcup/shared';
import { loadImageFromFile, revokeLoadedImage } from '../../avatars/upload-image';

/**
 * 真人 dm 右栏（2026-11）的纯展示 / 输入辅助：别名优先的显示名、标签文本
 * 解析、加入日期格式化与联系人照片压缩。组件只做状态与布局，这些规则集中
 * 在这里便于单测（不依赖 DOM 的部分）。
 */

/** 备注别名（去首尾空白）；空串 = 未设置。 */
export function annotationAlias(annotation: TeamMemberAnnotation | null): string {
  return (annotation?.alias ?? '').trim();
}

/**
 * 联系人显示名：用户设置的别名优先，否则成员自己设置的显示名。两处都空时
 * 由调用方回退成员 id（dm 对端解析的既有约定）。
 */
export function contactDisplayName(
  member: Pick<TeamMember, 'displayName'> | null,
  annotation: TeamMemberAnnotation | null,
): string {
  const alias = annotationAlias(annotation);
  if (alias.length > 0) return alias;
  return (member?.displayName ?? '').trim();
}

export interface ParsedContactTags {
  tags: string[];
  /** 超限原因；null = 合法。 */
  invalid: 'count' | 'length' | null;
}

/**
 * 标签输入解析（右栏资料页用逗号分隔编辑）：中英文逗号 / 换行均为分隔符，
 * 去首尾空白、丢弃空项、按首次出现去重；超量 / 单项超长返回 invalid，调用方
 * 提示且不落库（服务端会再校验一次）。
 */
export function parseContactTags(raw: string): ParsedContactTags {
  const tags: string[] = [];
  const seen = new Set<string>();
  let invalid: ParsedContactTags['invalid'] = null;
  for (const part of raw.split(/[,，\n]/)) {
    const tag = part.trim();
    if (tag.length === 0 || seen.has(tag)) continue;
    if (tag.length > TEAM_MEMBER_ANNOTATION_LIMITS.tagLength) {
      invalid = 'length';
      continue;
    }
    if (tags.length >= TEAM_MEMBER_ANNOTATION_LIMITS.tags) {
      invalid = 'count';
      continue;
    }
    seen.add(tag);
    tags.push(tag);
  }
  return { tags, invalid };
}

/** 资料页编辑态回填：标签用中文逗号连接（解析器两种逗号都接受）。 */
export function contactTagsText(annotation: TeamMemberAnnotation | null): string {
  return (annotation?.tags ?? []).join('，');
}

/** 加入时间 / 好友起始时间：本地日期（与微信「Add time」一样只显示日粒度）。 */
export function formatContactDate(value: number | null, locale?: string): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
    }).format(new Date(value));
  } catch {
    return new Date(value).toLocaleDateString();
  }
}

/** 最近在线时间：日期 + 时:分（离线成员才展示）。 */
export function formatContactDateTime(value: number | null, locale?: string): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(value));
  } catch {
    return new Date(value).toLocaleString();
  }
}

export interface ContactPhotoOptions {
  /** 长边上限；替代头像用 192（左栏 40–96px 足够），照片备注用 512。 */
  maxSide?: number;
  /** data URL 字符上限；与 shared 契约的 avatar / photo 上限一致。 */
  maxChars?: number;
}

/**
 * 联系人照片 / 替代头像：选图后等比缩放、JPEG 编码为 data URL。超限时逐档
 * 降尺寸 / 降质量，直到落进服务端契约上限；仍超限或无法解码则抛错，由组件
 * 提示换一张。JPEG 无 alpha，先铺白底（透明 PNG 不会变黑）。
 */
export async function contactPhotoDataUrl(
  file: File,
  options: ContactPhotoOptions = {},
): Promise<string> {
  const maxSide = options.maxSide ?? 512;
  const maxChars = options.maxChars ?? TEAM_MEMBER_ANNOTATION_LIMITS.photo;
  const image = await loadImageFromFile(file);
  try {
    const sourceWidth = image.naturalWidth || image.width;
    const sourceHeight = image.naturalHeight || image.height;
    if (sourceWidth <= 0 || sourceHeight <= 0) throw new Error('empty image');
    const variants = [
      [maxSide, 0.82],
      [maxSide, 0.68],
      [maxSide * 0.75, 0.78],
      [maxSide * 0.5, 0.78],
      [128, 0.75],
    ] as const;
    for (const [side, quality] of variants) {
      const scale = Math.min(1, side / Math.max(sourceWidth, sourceHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(sourceWidth * scale));
      canvas.height = Math.max(1, Math.round(sourceHeight * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('canvas 2d unavailable');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', quality);
      if (dataUrl.length <= maxChars) return dataUrl;
    }
    throw new Error('photo too large');
  } finally {
    revokeLoadedImage(image);
  }
}
