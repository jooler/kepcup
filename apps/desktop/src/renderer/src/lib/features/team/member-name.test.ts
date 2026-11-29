import { describe, expect, it } from 'vitest';
import { resolveDmPeerName } from './member-name';

/**
 * dm 对端显示名解析（2026-11 首帧 id→名字闪烁修复）：名册未到且没有别名 /
 * 名字缓存时返回 pending，UI 渲染骨架而不是把主体 id 当名字上屏；名册已加载
 * 且成员确实没有 displayName 时，才回退 id。
 */
describe('resolveDmPeerName', () => {
  it('别名优先于名册 / 缓存', () => {
    expect(
      resolveDmPeerName({
        alias: '老鲍',
        rosterName: '鲍勃',
        cachedName: 'Bob',
        memberId: 'mbr_bob',
        rosterResolved: true,
      }),
    ).toEqual({ title: '老鲍', pending: false });
  });

  it('名册显示名优先于同步缓存', () => {
    expect(
      resolveDmPeerName({
        alias: null,
        rosterName: '鲍勃',
        cachedName: 'Bob',
        memberId: 'mbr_bob',
        rosterResolved: true,
      }),
    ).toEqual({ title: '鲍勃', pending: false });
  });

  it('名册未到但有同步缓存：立即用缓存名，不 pending', () => {
    expect(
      resolveDmPeerName({
        alias: null,
        rosterName: null,
        cachedName: 'Bob',
        memberId: 'mbr_bob',
        rosterResolved: false,
      }),
    ).toEqual({ title: 'Bob', pending: false });
  });

  it('名册未到且无缓存：pending，title 只是主体 id 占位', () => {
    expect(
      resolveDmPeerName({
        alias: null,
        rosterName: null,
        cachedName: null,
        memberId: 'mbr_bob',
        rosterResolved: false,
      }),
    ).toEqual({ title: 'mbr_bob', pending: true });
  });

  it('名册已加载且成员没有显示名：回退 id，不再 pending', () => {
    expect(
      resolveDmPeerName({
        alias: null,
        rosterName: '',
        cachedName: null,
        memberId: 'mbr_bob',
        rosterResolved: true,
      }),
    ).toEqual({ title: 'mbr_bob', pending: false });
  });

  it('空白名字视为没有名字（别名 / 名册 / 缓存同一口径）', () => {
    expect(
      resolveDmPeerName({
        alias: '  ',
        rosterName: '\t',
        cachedName: '\n',
        memberId: 'mbr_bob',
        rosterResolved: false,
      }),
    ).toEqual({ title: 'mbr_bob', pending: true });
  });
});
