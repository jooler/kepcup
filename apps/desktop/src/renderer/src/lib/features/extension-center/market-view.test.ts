import { describe, expect, it } from 'vitest';
import type { PluginMarketEntry } from '@kepcup/shared';
import {
  MARKET_HOME_CATEGORY_LIMIT,
  categoryKeysOf,
  categoryMarketEntries,
  createMarketNav,
  descriptionPreview,
  groupMarketByCategory,
  homeMarketSections,
  marketNavBack,
  marketNavGo,
  marketNavPush,
  marketNavSearch,
  marketNavSelectBrowse,
  marketNavTrail,
  searchMarketEntries,
  sortMarketLatest,
  visibleMarketEntries,
} from './market-view';

/** 市场条目夹具：未指定的字段按最小可用值补全。 */
function entry(overrides: Partial<PluginMarketEntry> & { id: string }): PluginMarketEntry {
  const { id, ...rest } = overrides;
  return {
    id,
    version: '1.0.0',
    tier: 'verified',
    name: id,
    description: '',
    author: null,
    categories: [],
    capabilitySummary: '',
    iconDataUri: null,
    size: 1024,
    updatedAt: 0,
    compatible: true,
    incompatibleReason: null,
    installed: null,
    revoked: null,
    encrypted: false,
    ...rest,
  };
}

describe('sortMarketLatest', () => {
  it('按 updatedAt 降序，同时间按名称、id 升序，且不改动入参', () => {
    const input = [
      entry({ id: 'b', name: 'Beta', updatedAt: 100 }),
      entry({ id: 'a', name: 'Alpha', updatedAt: 100 }),
      entry({ id: 'c', name: 'Gamma', updatedAt: 300 }),
      entry({ id: 'a2', name: 'alpha', updatedAt: 100 }),
    ];
    const snapshot = input.map((item) => item.id);
    const sorted = sortMarketLatest(input);
    expect(sorted.map((item) => item.id)).toEqual(['c', 'a', 'a2', 'b']);
    expect(input.map((item) => item.id)).toEqual(snapshot);
  });
});

describe('categoryKeysOf / groupMarketByCategory', () => {
  it('多类别条目返回全部类别；无类别归入 other', () => {
    expect(categoryKeysOf(entry({ id: 'multi', categories: ['mcp', 'skill'] }))).toEqual([
      'skill',
      'mcp',
    ]);
    expect(categoryKeysOf(entry({ id: 'none', categories: [] }))).toEqual(['other']);
    expect(categoryKeysOf(entry({ id: 'model', categories: ['capability-model'] }))).toEqual([
      'capability-model',
    ]);
  });

  it('按固定类别顺序分组、other 殿后、空类别省略，多类别条目进多个组', () => {
    const groups = groupMarketByCategory([
      entry({ id: 'p-other', name: 'Other', categories: [], updatedAt: 500 }),
      entry({ id: 'p-mcp', name: 'Tool', categories: ['mcp'], updatedAt: 100 }),
      entry({ id: 'p-multi', name: 'Multi', categories: ['skill', 'connector'], updatedAt: 200 }),
      entry({ id: 'p-model', name: 'Model', categories: ['capability-model'], updatedAt: 300 }),
    ]);
    expect(groups.map((group) => group.category)).toEqual([
      'skill',
      'connector',
      'mcp',
      'capability-model',
      'other',
    ]);
    expect(
      groups.find((group) => group.category === 'skill')?.entries.map((item) => item.id),
    ).toEqual(['p-multi']);
    expect(
      groups.find((group) => group.category === 'connector')?.entries.map((item) => item.id),
    ).toEqual(['p-multi']);
    expect(
      groups.find((group) => group.category === 'other')?.entries.map((item) => item.id),
    ).toEqual(['p-other']);
  });

  it('组内按最新排序', () => {
    const groups = groupMarketByCategory([
      entry({ id: 'old', categories: ['skill'], updatedAt: 10 }),
      entry({ id: 'new', categories: ['skill'], updatedAt: 20 }),
    ]);
    expect(groups[0]?.entries.map((item) => item.id)).toEqual(['new', 'old']);
  });
});

describe('homeMarketSections', () => {
  it('每类只取最新 N 个并给出总数与 hasMore', () => {
    const entries = Array.from({ length: MARKET_HOME_CATEGORY_LIMIT + 2 }, (_, index) =>
      entry({ id: `skill-${index}`, categories: ['skill'], updatedAt: index }),
    );
    entries.push(entry({ id: 'other-0', categories: [], updatedAt: 1 }));
    const sections = homeMarketSections(entries);
    const skill = sections.find((section) => section.category === 'skill');
    expect(skill?.entries).toHaveLength(MARKET_HOME_CATEGORY_LIMIT);
    expect(skill?.total).toBe(MARKET_HOME_CATEGORY_LIMIT + 2);
    expect(skill?.hasMore).toBe(true);
    // 最新在前：最高 updatedAt 的条目排第一。
    expect(skill?.entries[0]?.id).toBe(`skill-${MARKET_HOME_CATEGORY_LIMIT + 1}`);
    expect(sections.find((section) => section.category === 'other')?.entries).toHaveLength(1);
    expect(sections.find((section) => section.category === 'other')?.hasMore).toBe(false);
  });

  it('刚好等于上限时 hasMore 为 false；自定义 limit 生效；空输入返回空数组', () => {
    const entries = [
      entry({ id: 'a', categories: ['mcp'], updatedAt: 1 }),
      entry({ id: 'b', categories: ['mcp'], updatedAt: 2 }),
      entry({ id: 'c', categories: ['mcp'], updatedAt: 3 }),
    ];
    expect(homeMarketSections(entries, 3)[0]).toMatchObject({ total: 3, hasMore: false });
    expect(homeMarketSections(entries, 2)[0]?.entries.map((item) => item.id)).toEqual(['c', 'b']);
    expect(homeMarketSections([])).toEqual([]);
  });
});

describe('categoryMarketEntries / visibleMarketEntries', () => {
  const entries = [
    entry({ id: 'v1', tier: 'verified', categories: ['skill'], updatedAt: 1 }),
    entry({ id: 'c1', tier: 'community', categories: ['skill'], updatedAt: 3 }),
    entry({ id: 'other', tier: 'verified', categories: [], updatedAt: 2 }),
  ];

  it('类别页返回该类别全部条目且最新在前；other 可查', () => {
    expect(categoryMarketEntries(entries, 'skill').map((item) => item.id)).toEqual(['c1', 'v1']);
    expect(categoryMarketEntries(entries, 'other').map((item) => item.id)).toEqual(['other']);
    expect(categoryMarketEntries(entries, 'mail')).toEqual([]);
  });

  it('默认过滤社区条目，展开后包含；不改动入参', () => {
    const snapshot = entries.length;
    expect(visibleMarketEntries(entries, false).map((item) => item.id)).toEqual(['v1', 'other']);
    expect(visibleMarketEntries(entries, true).map((item) => item.id)).toEqual([
      'v1',
      'c1',
      'other',
    ]);
    expect(entries).toHaveLength(snapshot);
  });
});

describe('searchMarketEntries', () => {
  const entries = [
    entry({
      id: 'io.test/alpha',
      name: 'Alpha Tool',
      description: 'Verified alpha plugin',
      author: 'Alice',
      capabilitySummary: 'manage calendars',
      updatedAt: 1,
    }),
    entry({
      id: 'io.test/beta',
      name: 'Beta Tool',
      description: 'Community beta plugin',
      capabilitySummary: 'sync mail',
      updatedAt: 2,
    }),
  ];

  it('多词 AND、大小写不敏感，覆盖 id / 名称 / 描述 / 作者 / 能力摘要', () => {
    expect(searchMarketEntries(entries, 'ALPHA calendar').map((item) => item.id)).toEqual([
      'io.test/alpha',
    ]);
    expect(searchMarketEntries(entries, 'io.test/beta').map((item) => item.id)).toEqual([
      'io.test/beta',
    ]);
    expect(searchMarketEntries(entries, 'alice').map((item) => item.id)).toEqual(['io.test/alpha']);
    expect(searchMarketEntries(entries, 'sync').map((item) => item.id)).toEqual(['io.test/beta']);
    expect(searchMarketEntries(entries, 'tool')).toHaveLength(2);
    // 结果按最新排序（beta updatedAt=2 在前）。
    expect(searchMarketEntries(entries, 'tool').map((item) => item.id)).toEqual([
      'io.test/beta',
      'io.test/alpha',
    ]);
  });

  it('无命中或空白查询返回空数组', () => {
    expect(searchMarketEntries(entries, 'nothing-matches')).toEqual([]);
    expect(searchMarketEntries(entries, '   ')).toEqual([]);
  });
});

describe('descriptionPreview', () => {
  it('短文本不截断，长文本折叠到阈值、展开后恢复全文', () => {
    expect(descriptionPreview('short', false, 10)).toEqual({ text: 'short', truncated: false });
    expect(descriptionPreview('0123456789abcdef', false, 10)).toEqual({
      text: '0123456789',
      truncated: true,
    });
    expect(descriptionPreview('0123456789abcdef', true, 10)).toEqual({
      text: '0123456789abcdef',
      truncated: false,
    });
  });
});

describe('MarketNav', () => {
  const skill = { kind: 'category', category: 'skill' } as const;
  const all = { kind: 'all' } as const;
  const detail = (id: string) => ({ kind: 'detail', pluginId: id }) as const;

  it('初始在首页；栈空时返回不动作', () => {
    const nav = createMarketNav();
    expect(nav.current).toEqual({ kind: 'home' });
    expect(marketNavTrail(nav)).toEqual([{ kind: 'home' }]);
    expect(marketNavBack(nav)).toBe(nav);
  });

  it('push / back 保留来路', () => {
    let nav = createMarketNav();
    nav = marketNavSelectBrowse(nav, skill);
    nav = marketNavPush(nav, detail('p/one'));
    expect(marketNavTrail(nav)).toEqual([{ kind: 'home' }, skill, detail('p/one')]);
    nav = marketNavBack(nav);
    expect(nav.current).toEqual(skill);
    expect(marketNavTrail(nav)).toEqual([{ kind: 'home' }, skill]);
    nav = marketNavBack(nav);
    expect(nav.current).toEqual({ kind: 'home' });
    expect(nav.stack).toEqual([]);
  });

  it('同层切换浏览视图替换当前项，返回仍回首页', () => {
    let nav = createMarketNav();
    nav = marketNavSelectBrowse(nav, skill);
    nav = marketNavSelectBrowse(nav, all);
    expect(marketNavTrail(nav)).toEqual([{ kind: 'home' }, all]);
    nav = marketNavSelectBrowse(nav, { kind: 'category', category: 'mcp' });
    expect(marketNavTrail(nav)).toEqual([{ kind: 'home' }, { kind: 'category', category: 'mcp' }]);
    expect(marketNavBack(nav).current).toEqual({ kind: 'home' });
  });

  it('搜索：进入压栈、继续输入原地替换、清空退回上一视图', () => {
    let nav = marketNavSelectBrowse(createMarketNav(), skill);
    nav = marketNavSearch(nav, '  alpha  ');
    expect(nav.current).toEqual({ kind: 'search', query: 'alpha' });
    expect(nav.stack).toEqual([{ kind: 'home' }, skill]);

    nav = marketNavSearch(nav, 'alpha tool');
    expect(nav.current).toEqual({ kind: 'search', query: 'alpha tool' });
    expect(nav.stack).toEqual([{ kind: 'home' }, skill]);

    const cleared = marketNavSearch(nav, '   ');
    expect(cleared.current).toEqual(skill);
    expect(cleared.stack).toEqual([{ kind: 'home' }]);

    // 从类别页切换类别：替换当前视图，保留来路栈。
    const switched = marketNavSelectBrowse(cleared, all);
    expect(switched.current).toEqual(all);
    expect(switched.stack).toEqual([{ kind: 'home' }]);

    // 非搜索视图收到空查询不动作。
    const home = createMarketNav();
    expect(marketNavSearch(home, '')).toBe(home);
  });

  it('面包屑跳转截断其后路径；越界 / 当前项 / 非整数不动作', () => {
    let nav = createMarketNav();
    nav = marketNavSelectBrowse(nav, skill);
    nav = marketNavPush(nav, detail('p/one'));
    expect(marketNavGo(nav, 0)).toEqual({ current: { kind: 'home' }, stack: [] });
    expect(marketNavGo(nav, 1)).toEqual({ current: skill, stack: [{ kind: 'home' }] });
    expect(marketNavGo(nav, 2)).toBe(nav);
    expect(marketNavGo(nav, 3)).toBe(nav);
    expect(marketNavGo(nav, -1)).toBe(nav);
    expect(marketNavGo(nav, 1.5)).toBe(nav);
  });
});
