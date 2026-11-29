import { describe, expect, it } from 'vitest';
import type { TeamMemberAnnotation } from '@kepcup/shared';
import {
  annotationAlias,
  contactDisplayName,
  contactTagsText,
  formatContactDate,
  formatContactDateTime,
  parseContactTags,
} from './member-contact';

function annotation(overrides: Partial<TeamMemberAnnotation> = {}): TeamMemberAnnotation {
  return {
    alias: '',
    mobile: '',
    tags: [],
    remark: '',
    avatar: null,
    photo: null,
    hasPhoto: false,
    updatedAt: 1,
    ...overrides,
  };
}

describe('联系人显示名', () => {
  it('别名优先；空白别名 / 无备注回退成员显示名', () => {
    const member = { displayName: '任永刚' };
    expect(annotationAlias(annotation())).toBe('');
    expect(contactDisplayName(member, null)).toBe('任永刚');
    expect(contactDisplayName(member, annotation({ alias: '  ' }))).toBe('任永刚');
    expect(contactDisplayName(member, annotation({ alias: ' 永刚 ' }))).toBe('永刚');
    expect(contactDisplayName(null, annotation({ alias: '永刚' }))).toBe('永刚');
    expect(contactDisplayName(null, null)).toBe('');
  });
});

describe('标签输入解析', () => {
  it('中英文逗号 / 换行分隔，去空白、去空项、按首次出现去重', () => {
    expect(parseContactTags(' 设计，客户, 设计\n , 伙伴 ')).toEqual({
      tags: ['设计', '客户', '伙伴'],
      invalid: null,
    });
    expect(parseContactTags('')).toEqual({ tags: [], invalid: null });
  });

  it('单项超长 / 数量超限返回 invalid（调用方不落库）', () => {
    expect(parseContactTags('x'.repeat(25)).invalid).toBe('length');
    expect(
      parseContactTags(Array.from({ length: 21 }, (_, i) => `tag${i}`).join(',')).invalid,
    ).toBe('count');
  });

  it('编辑态回填用中文逗号连接', () => {
    expect(contactTagsText(annotation({ tags: ['设计', '客户'] }))).toBe('设计，客户');
    expect(contactTagsText(null)).toBe('');
  });
});

describe('日期格式化', () => {
  it('加入时间 / 最近在线时间格式化；空值返回 null', () => {
    const stamp = Date.UTC(2026, 10, 29, 12, 34);
    expect(formatContactDate(stamp, 'en-US')).toContain('2026');
    expect(formatContactDateTime(stamp, 'en-US')).toContain('2026');
    expect(formatContactDate(null)).toBeNull();
    expect(formatContactDateTime(Number.NaN)).toBeNull();
  });
});
