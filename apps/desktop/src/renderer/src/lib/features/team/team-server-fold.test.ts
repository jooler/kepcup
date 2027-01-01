import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  isTeamServerConnected,
  isTeamServerFolded,
  pruneTeamServerFold,
  teamServerEntryCount,
  teamServerFoldHeader,
  teamServerUnreadSummary,
  toggleTeamServerFold,
} from './team-server-fold';

/**
 * 左栏「团队服务端」按服务端折叠（形态对齐「Bot 对话」分组）：
 * 纯逻辑（每个 serverHash 独立切换、默认展开、折叠标题计数与未读聚合、断线 / 空态）
 * + 组件接线断言。
 */

describe('team-server-fold 状态判定', () => {
  it('默认展开；空 hash / 未知服务端视为展开', () => {
    expect(isTeamServerFolded({}, 'hash_a')).toBe(false);
    expect(isTeamServerFolded({ hash_a: false }, 'hash_a')).toBe(false);
    expect(isTeamServerFolded({ hash_a: true }, 'hash_a')).toBe(true);
    expect(isTeamServerFolded({ '': true }, '')).toBe(false);
  });

  it('按服务端独立切换：折叠 A 不影响 B，再点 A 恢复展开', () => {
    const first = toggleTeamServerFold({}, 'hash_a');
    expect(first).toEqual({ hash_a: true });
    expect(isTeamServerFolded(first, 'hash_a')).toBe(true);
    expect(isTeamServerFolded(first, 'hash_b')).toBe(false);

    const both = toggleTeamServerFold(first, 'hash_b');
    expect(both).toEqual({ hash_a: true, hash_b: true });

    const reopened = toggleTeamServerFold(both, 'hash_a');
    expect(reopened).toEqual({ hash_b: true });
    expect(isTeamServerFolded(reopened, 'hash_a')).toBe(false);
    expect(isTeamServerFolded(reopened, 'hash_b')).toBe(true);
  });

  it('切换返回新对象，不改原状态；空 hash 为无操作拷贝', () => {
    const before = { hash_a: true };
    const after = toggleTeamServerFold(before, 'hash_b');
    expect(before).toEqual({ hash_a: true });
    expect(after).not.toBe(before);
    const noop = toggleTeamServerFold(before, '');
    expect(noop).toEqual(before);
    expect(noop).not.toBe(before);
  });

  it('prune：服务端被移除 / 登出后清掉折叠记录；无变化时返回原对象', () => {
    const fold = { hash_a: true, hash_b: true };
    expect(pruneTeamServerFold(fold, ['hash_b', 'hash_c'])).toEqual({ hash_b: true });
    const same = pruneTeamServerFold(fold, ['hash_a', 'hash_b']);
    expect(same).toBe(fold);
    const emptyFold = {};
    expect(pruneTeamServerFold(emptyFold, ['hash_a'])).toBe(emptyFold);
  });
});

describe('team-server-fold 折叠标题计数与未读聚合', () => {
  const roster = (bots = 0, members = 0, projects = 0) => ({ bots, members, projects });

  it('条目总数 = 会话行 + 名册（Bot / 真人 / 项目组）', () => {
    expect(teamServerEntryCount(0, roster())).toBe(0);
    expect(teamServerEntryCount(3, roster(2, 1, 4))).toBe(10);
  });

  it('未读聚合：@提及与未读分别累加，负数 / 非数归零', () => {
    const summary = teamServerUnreadSummary([
      { mentionCount: 2, unreadCount: 2 },
      { mentionCount: 0, unreadCount: 3 },
      { mentionCount: -1, unreadCount: Number.NaN },
      { mentionCount: null, unreadCount: undefined },
    ]);
    expect(summary).toEqual({ mentions: 2, unread: 5 });
  });

  it('与行内角标同口径：正在查看的条目只跳过未读，@提及仍计入', () => {
    const rows = [
      { id: 'c1', mentionCount: 1, unreadCount: 4 },
      { id: 'c2', mentionCount: 0, unreadCount: 2 },
    ];
    const summary = teamServerUnreadSummary(rows, (row) => row.id === 'c1');
    expect(summary).toEqual({ mentions: 1, unread: 2 });
  });
});

describe('team-server-fold 折叠标题（断线 / 空态 / 展开）', () => {
  const roster = { bots: 1, members: 1, projects: 1 };
  const rows = [{ id: 'c1', mentionCount: 0, unreadCount: 3 }];

  it('仅 connected 算已连接', () => {
    expect(isTeamServerConnected('connected')).toBe(true);
    for (const status of ['idle', 'connecting', 'unavailable', 'unauthenticated', 'disabled']) {
      expect(isTeamServerConnected(status)).toBe(false);
    }
  });

  it('已连接 + 折叠：返回条目数与未读汇总', () => {
    const header = teamServerFoldHeader({
      status: 'connected',
      folded: true,
      rows,
      roster,
    });
    expect(header).toEqual({
      entryCount: 1 + 1 + 1 + 1,
      unread: { mentions: 0, unread: 3 },
    });
  });

  it('断线（含离线缓存带未读）折叠：不显示条目数与未读，与展开只显示占位同口径', () => {
    const header = teamServerFoldHeader({
      status: 'unavailable',
      folded: true,
      rows: [{ id: 'c1', mentionCount: 2, unreadCount: 5 }],
      roster,
    });
    expect(header).toEqual({ entryCount: null, unread: null });
  });

  it('未折叠：不显示条目数与未读（未读角标仍在行内）', () => {
    const header = teamServerFoldHeader({
      status: 'connected',
      folded: false,
      rows,
      roster,
    });
    expect(header).toEqual({ entryCount: null, unread: null });
  });

  it('已连接 + 空态折叠：不显示条目数；未读为 0（标题不挂角标）', () => {
    const header = teamServerFoldHeader({
      status: 'connected',
      folded: true,
      rows: [],
      roster: { bots: 0, members: 0, projects: 0 },
    });
    expect(header).toEqual({ entryCount: null, unread: { mentions: 0, unread: 0 } });
  });

  it('已连接 + 仅名册有条目：条目数计名册', () => {
    const header = teamServerFoldHeader({
      status: 'connected',
      folded: true,
      rows: [],
      roster: { bots: 2, members: 0, projects: 1 },
    });
    expect(header.entryCount).toBe(3);
    expect(header.unread).toEqual({ mentions: 0, unread: 0 });
  });

  it('正在查看的条目：未读不计、@提及仍计', () => {
    const header = teamServerFoldHeader({
      status: 'connected',
      folded: true,
      rows: [
        { id: 'c1', mentionCount: 1, unreadCount: 4 },
        { id: 'c2', mentionCount: 0, unreadCount: 2 },
      ],
      roster,
      isViewing: (row) => row.id === 'c1',
    });
    expect(header.unread).toEqual({ mentions: 1, unread: 2 });
  });
});

describe('TeamConversationsGroup 折叠接线', () => {
  const source = readFileSync(new URL('./TeamConversationsGroup.svelte', import.meta.url), 'utf8');

  it('服务端标题是可点折叠按钮（aria-expanded + 状态在本组件 state）', () => {
    expect(source).toMatch(
      /import\s*\{[^}]*\bisTeamServerFolded\b[^}]*\}\s*from\s*'\.\/team-server-fold'/,
    );
    expect(source).toContain('data-testid={`team-server-toggle-${group.serverHash}`}');
    expect(source).toContain('aria-expanded={!serverFolded}');
    expect(source).toContain('onclick={() => toggleServerFold(group.serverHash)}');
    expect(source).toContain('foldedServers = toggleTeamServerFold(foldedServers, serverHash)');
  });

  it('折叠标题计数 / 未读走 teamServerFoldHeader（断线与展开分支共用 connected 口径）', () => {
    expect(source).toContain(
      'const serverFolded = !collapsed && isTeamServerFolded(foldedServers, group.serverHash)',
    );
    expect(source).toContain('const foldHeader = teamServerFoldHeader({');
    expect(source).toContain('const connected = isTeamServerConnected(group.status)');
    expect(source).toContain('{#if serverFolded}');
    expect(source).toContain("{:else if !connected}");
    expect(source).not.toContain("group.status !== 'connected'");
    expect(source).toContain('{#if foldHeader.unread !== null}');
    expect(source).toContain('{#if foldHeader.entryCount !== null}');
    expect(source).toContain('data-testid={`team-server-count-${group.serverHash}`}');
    expect(source).toContain('data-testid={`team-server-mention-${group.serverHash}`}');
    expect(source).toContain('data-testid={`team-server-unread-${group.serverHash}`}');
  });

  it('折叠标题数字用 sr-only 文案承载无障碍名称，数字 span aria-hidden 并保留 title', () => {
    for (const [key, expression, testid] of [
      ['team.foldedEntryCount', 'foldHeader.entryCount', 'team-server-count-'],
      ['team.foldedUnread', 'foldHeader.unread.unread', 'team-server-unread-'],
      ['team.foldedMentions', 'foldHeader.unread.mentions', 'team-server-mention-'],
    ] as const) {
      const tCall = `t('${key}', { count: ${expression} })`;
      // sr-only 文案带数字（与数字 span 的 title 同一句），作为按钮可访问名的一部分。
      expect(source).toMatch(
        new RegExp(
          `<span\\s+class="sr-only"\\s*>\\s*\\{${tCall.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\}\\s*<\\/span\\s*>`,
        ),
      );
      // 数字 span 对读屏隐藏（避免重复朗读），title 保留；不再在裸 span 上挂 aria-label。
      const marker = `data-testid={\`${testid}\${group.serverHash}\`}`;
      const markerAt = source.indexOf(marker);
      expect(markerAt).toBeGreaterThan(-1);
      const tagStart = source.lastIndexOf('<span', markerAt);
      const badgeTag = source.slice(tagStart, source.indexOf('>', markerAt) + 1);
      expect(badgeTag).toContain('aria-hidden="true"');
      expect(badgeTag).toContain(`title={${tCall}}`);
      expect(badgeTag).not.toContain('aria-label');
    }
    expect(source).not.toMatch(/aria-label=\{t\('team\.folded/);
  });

  it('按钮 class 与 Bot 对话分组对齐（无 hover 变色），并清理已移除服务端的折叠记录', () => {
    expect(source).not.toContain('select-none hover:text-foreground');
    expect(source).toContain('const pruned = pruneTeamServerFold(foldedServers, present)');
    expect(source).toContain('if (pruned !== foldedServers) foldedServers = pruned');
  });
});
