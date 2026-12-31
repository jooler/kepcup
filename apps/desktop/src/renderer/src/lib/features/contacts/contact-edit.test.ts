import { describe, expect, it } from 'vitest';
import {
  CONTACT_REMARK_AVATAR_MAX_BYTES,
  contactAvatarUrl,
  contactDisplayName,
  contactDisplayNameForUser,
  contactInitial,
  contactMetaDraftOf,
  contactRemarkNameForUser,
  formatContactTagsInput,
  isValidRemarkAvatarDataUrl,
  normalizeContactRemarkInput,
  parseContactRemarkInput,
  parseContactTagsInput,
  remarkAvatarBase64DecodedBytes,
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

  it('显示名：备注名优先，否则对方显示名，再退回 userId；自己条目忽略备注', () => {
    expect(contactDisplayName({ remark: '老张', displayName: '张三', userId: 'u1' })).toBe('老张');
    expect(contactDisplayName({ remark: '  ', displayName: '张三', userId: 'u1' })).toBe('张三');
    expect(contactDisplayName({ remark: '', displayName: '', userId: 'u1' })).toBe('u1');
    expect(
      contactDisplayName({ remark: '老张', displayName: '张三', userId: 'u1', isSelf: true }),
    ).toBe('张三');
  });

  it('按 userId 解析显示名：备注名贯穿（忽略自己 / 空备注 / 未在通讯录）', () => {
    const base = {
      displayName: '张三',
      avatarUrl: null,
      remark: '',
      remarkAvatar: null,
      tags: [],
      blocked: false,
      isSelf: false,
      updatedAt: null,
    };
    const contacts = [
      { ...base, userId: 'u_peer', remark: '老张' },
      { ...base, userId: 'u_plain', remark: '   ' },
      { ...base, userId: 'u_me', displayName: '我', remark: '不能对自己生效', isSelf: true },
    ];
    expect(contactRemarkNameForUser(contacts, 'u_peer')).toBe('老张');
    expect(contactRemarkNameForUser(contacts, 'u_plain')).toBeNull();
    expect(contactRemarkNameForUser(contacts, 'u_me', 'u_me')).toBeNull();
    expect(contactRemarkNameForUser(contacts, null)).toBeNull();

    expect(contactDisplayNameForUser(contacts, 'u_peer', '张三')).toBe('老张');
    expect(contactDisplayNameForUser(contacts, 'u_plain', '张三')).toBe('张三');
    expect(contactDisplayNameForUser(contacts, 'u_unknown', '外部')).toBe('外部');
    // 自己永远不用备注名。
    expect(contactDisplayNameForUser(contacts, 'u_me', '我', 'u_me')).toBe('我');
    // 无 fallback 时用通讯录里的 displayName，再退回 userId。
    expect(contactDisplayNameForUser(contacts, 'u_plain', '')).toBe('张三');
    expect(contactDisplayNameForUser(contacts, 'u_missing', '')).toBe('u_missing');
  });

  it('首字符占位：中文 / 英文 / emoji 按码点取首字符', () => {
    expect(contactInitial('张三')).toBe('张');
    expect(contactInitial('alice')).toBe('A');
    expect(contactInitial('😀 smile')).toBe('😀');
    expect(contactInitial('  ')).toBe('?');
    expect(contactInitial('')).toBe('?');
  });

  it('草稿：自己的条目不带备注 / 标签', () => {
    const self = {
      userId: 'me',
      displayName: '我自己',
      avatarUrl: null,
      remark: 'x',
      remarkAvatar: null,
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

  it('备注头像：严格 base64 与 128 KiB 上限校验', () => {
    expect(isValidRemarkAvatarDataUrl('data:image/png;base64,YQ==')).toBe(true);
    expect(isValidRemarkAvatarDataUrl('data:image/jpeg;base64,YWI=')).toBe(true);
    expect(isValidRemarkAvatarDataUrl('data:image/webp;base64,YWJj')).toBe(true);
    // 前缀 / 字符 / 长度 / 非规范填充都拒绝（与服务端 Strict base64 同口径）。
    expect(isValidRemarkAvatarDataUrl('data:image/gif;base64,YQ==')).toBe(false);
    expect(isValidRemarkAvatarDataUrl('data:image/png;base64,YQ=')).toBe(false);
    expect(isValidRemarkAvatarDataUrl('data:image/png;base64,not-base64!')).toBe(false);
    expect(isValidRemarkAvatarDataUrl('data:image/png;base64,YR==')).toBe(false);
    expect(isValidRemarkAvatarDataUrl('data:image/png;base64,')).toBe(false);
    expect(isValidRemarkAvatarDataUrl(null)).toBe(false);
    // 128 KiB 边界：恰好上限通过，多 1 字节拒绝。
    const maxPayload = `${'A'.repeat(174760 + 3)}=`;
    expect(remarkAvatarBase64DecodedBytes(maxPayload)).toBe(CONTACT_REMARK_AVATAR_MAX_BYTES);
    expect(isValidRemarkAvatarDataUrl(`data:image/png;base64,${maxPayload}`)).toBe(true);
    const tooLarge = 'A'.repeat(174764);
    expect(remarkAvatarBase64DecodedBytes(tooLarge)).toBe(CONTACT_REMARK_AVATAR_MAX_BYTES + 1);
    expect(isValidRemarkAvatarDataUrl(`data:image/png;base64,${tooLarge}`)).toBe(false);
  });

  it('头像显示值：备注头像（仅自己可见）优先，其次公开头像，再回落兜底；自己条目忽略备注头像', () => {
    const remark = 'data:image/png;base64,YQ==';
    const pub = 'https://example.test/a.png';
    expect(contactAvatarUrl({ avatarUrl: pub, remarkAvatar: remark, isSelf: false })).toBe(remark);
    expect(contactAvatarUrl({ avatarUrl: pub, remarkAvatar: null, isSelf: false })).toBe(pub);
    expect(contactAvatarUrl({ avatarUrl: null, remarkAvatar: null, isSelf: false })).toBeNull();
    expect(
      contactAvatarUrl({ avatarUrl: null, remarkAvatar: null, isSelf: false }, 'blob:fallback'),
    ).toBe('blob:fallback');
    // 自己条目不受备注头像影响（服务端也恒为 null，双保险）。
    expect(contactAvatarUrl({ avatarUrl: pub, remarkAvatar: remark, isSelf: true })).toBe(pub);
    expect(contactAvatarUrl({ avatarUrl: '  ', remarkAvatar: '  ', isSelf: false }, 'x')).toBe('x');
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
