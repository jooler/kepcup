import { describe, expect, it } from 'vitest';
import {
  contactDisplayName,
  contactMetaDraftOf,
  formatContactTagsInput,
  normalizeContactRemarkInput,
  parseContactRemarkInput,
  parseContactTagsInput,
  resolveContactTagsDraft,
} from './contact-edit';

describe('contact-edit：备注名 / 标签输入处理', () => {
  it('标签按逗号 / 顿号 / 换行拆分、trim、去重', () => {
    expect(parseContactTagsInput('同事，设计, 同事\n朋友、')).toEqual({
      tags: ['同事', '设计', '朋友'],
      error: null,
    });
    expect(parseContactTagsInput('   ')).toEqual({ tags: [], error: null });
  });

  it('标签超长 / 超个数报错（单项 ≤20 字、最多 20 个，与服务端一致）', () => {
    expect(parseContactTagsInput('a'.repeat(20))).toEqual({ tags: ['a'.repeat(20)], error: null });
    expect(parseContactTagsInput('a'.repeat(21))).toEqual({ tags: [], error: 'tooLong' });
    const many = Array.from({ length: 20 }, (_, index) => `t${index}`).join(',');
    expect(parseContactTagsInput(many).error).toBeNull();
    const tooMany = Array.from({ length: 21 }, (_, index) => `t${index}`).join(',');
    expect(parseContactTagsInput(tooMany)).toEqual({ tags: [], error: 'tooMany' });
  });

  it('显示名：备注名优先，否则对方显示名，再退回 userId', () => {
    expect(contactDisplayName({ remark: '老张', displayName: '张三', userId: 'u1' })).toBe('老张');
    expect(contactDisplayName({ remark: '  ', displayName: '张三', userId: 'u1' })).toBe('张三');
    expect(contactDisplayName({ remark: '', displayName: '', userId: 'u1' })).toBe('u1');
  });

  it('草稿：自己的条目不带备注 / 标签', () => {
    const self = {
      userId: 'me',
      displayName: '我自己',
      avatarUrl: null,
      remark: 'x',
      tags: ['t'],
      blocked: false,
      isSelf: true,
      updatedAt: null,
    };
    expect(contactMetaDraftOf(self)).toEqual({ remark: '', tags: '' });
    expect(
      contactMetaDraftOf({ ...self, isSelf: false, remark: ' 老张 ', tags: ['同事', '设计'] }),
    ).toEqual({ remark: ' 老张 ', tags: '同事，设计' });
    expect(formatContactTagsInput(['a', 'b'])).toBe('a，b');
    expect(normalizeContactRemarkInput('  老张  ')).toBe('老张');
  });

  it('备注按码点计长度：64 个汉字 / emoji 通过，65 个报错（不靠 UTF-16 maxlength）', () => {
    expect(parseContactRemarkInput('  老张  ')).toEqual({ remark: '老张', error: null });
    expect(parseContactRemarkInput('张'.repeat(64))).toEqual({
      remark: '张'.repeat(64),
      error: null,
    });
    expect(parseContactRemarkInput('张'.repeat(65)).error).toBe('tooLong');
    // emoji 是代理对：UTF-16 length=128，但码点只有 64 个，应通过。
    const emoji64 = '😀'.repeat(64);
    expect(emoji64.length).toBe(128);
    expect(parseContactRemarkInput(emoji64)).toEqual({ remark: emoji64, error: null });
    expect(parseContactRemarkInput('😀'.repeat(65)).error).toBe('tooLong');
    // trim 后再计数。
    expect(parseContactRemarkInput(`  ${'张'.repeat(64)}  `).error).toBeNull();
  });

  it('标签草稿未改动时保留服务端原标签（含逗号的标签不被拆分）；改动后才重新拆分', () => {
    const baseline = ['a,b', '同事'];
    const draft = formatContactTagsInput(baseline);
    expect(resolveContactTagsDraft(draft, draft, baseline)).toEqual({
      tags: ['a,b', '同事'],
      error: null,
    });
    expect(resolveContactTagsDraft('a,b，同事', 'a，同事', ['a', '同事'])).toEqual({
      tags: ['a', 'b', '同事'],
      error: null,
    });
    expect(resolveContactTagsDraft('a,b', 'a,b', baseline).tags).toEqual(['a,b', '同事']);
    // 改过的草稿仍走校验。
    expect(resolveContactTagsDraft('x'.repeat(21), draft, baseline)).toEqual({
      tags: [],
      error: 'tooLong',
    });
  });
});
