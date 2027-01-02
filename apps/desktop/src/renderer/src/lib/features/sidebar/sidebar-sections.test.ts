import { describe, expect, test } from 'vitest';
import {
  SECTION_NAME_MAX,
  SIDEBAR_SECTIONS_STORAGE_KEY,
  UNASSIGNED_SECTION_ID,
  assignConnectConversation,
  assignConversation,
  clearLegacySidebarSections,
  connectSectionIdOf,
  createSection,
  deleteSection,
  emptySidebarSections,
  hasSidebarState,
  hiddenEntryIds,
  isSectionMoveNoop,
  layoutSidebarSections,
  loadSidebarSections,
  moveSectionBefore,
  normalizeSidebarSections,
  renameSection,
  isConversationPinned,
  revealHiddenEntries,
  sectionIdOf,
  sectionStepTarget,
  togglePinned,
  toggleSectionCollapsed,
  unassignConversation,
  visibleSectionGroups,
  type SectionStorage,
} from './sidebar-sections';
import { foldHideIds, foldRevealIds, type FoldSignal } from './sidebar-fold';

function fakeStorage(initial: Record<string, string> = {}): SectionStorage & {
  store: Map<string, string>;
} {
  const store = new Map(Object.entries(initial));
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => void store.set(key, value),
    removeItem: (key) => void store.delete(key),
  };
}

const items = [{ id: 'butler' }, { id: 'a' }, { id: 'b' }];

describe('layoutSidebarSections', () => {
  test('只有未指定时不显示组名，并保持传入顺序', () => {
    const layout = layoutSidebarSections(items, emptySidebarSections());
    expect(layout.showHeaders).toBe(false);
    expect(layout.groups).toEqual([
      {
        id: UNASSIGNED_SECTION_ID,
        conversations: items,
        collapsed: false,
        hiddenIds: [],
        count: 3,
      },
    ]);
  });

  test('未指定曾被折叠（有隐藏条目），但自定义分组都删掉后列表仍展开', () => {
    const created = createSection(emptySidebarSections(), '项目', 'sec_a')!;
    const folded = toggleSectionCollapsed(created.state, UNASSIGNED_SECTION_ID, ['b']);
    expect(hiddenEntryIds(folded, UNASSIGNED_SECTION_ID)).toEqual(['b']);
    const removed = deleteSection(folded, 'sec_a');
    const layout = layoutSidebarSections(items, removed);
    expect(layout.showHeaders).toBe(false);
    expect(layout.groups[0]?.collapsed).toBe(false);
    expect(layout.groups[0]?.hiddenIds).toEqual([]);
    expect(layout.groups[0]?.conversations).toHaveLength(3);
  });

  test('自定义分组在前，未指定即使为空也留在顺序里；桶内保持原顺序', () => {
    const created = createSection(emptySidebarSections(), '项目', 'sec_projects');
    expect(created).not.toBeNull();
    const assigned = assignConversation(created!.state, 'a', 'sec_projects');
    const layout = layoutSidebarSections(items, assigned);
    expect(layout.showHeaders).toBe(true);
    expect(layout.groups.map((group) => group.id)).toEqual(['sec_projects', UNASSIGNED_SECTION_ID]);
    expect(layout.groups[0]?.conversations.map((item) => item.id)).toEqual(['a']);
    expect(layout.groups[1]?.conversations.map((item) => item.id)).toEqual(['butler', 'b']);
    expect(layout.groups[0]?.count).toBe(1);
  });

  test('折叠只写隐藏集合并透传到分组；对话仍留在分组数据里', () => {
    const created = createSection(emptySidebarSections(), '项目', 'sec_projects')!;
    const assigned = assignConversation(created.state, 'a', 'sec_projects');
    const folded = toggleSectionCollapsed(assigned, 'sec_projects', ['a']);
    const layout = layoutSidebarSections(items, folded);
    expect(layout.groups[0]?.collapsed).toBe(true);
    // 隐藏集合与组内实际存在的条目取交集（组内只有 a）
    expect(layout.groups[0]?.hiddenIds).toEqual(['a']);
    expect(layout.groups[0]?.conversations.map((item) => item.id)).toEqual(['a']);
    expect(layout.groups[0]?.count).toBe(1);
    // 隐藏 id 不在本组、已不存在的条目不计入 hiddenIds
    const stale = toggleSectionCollapsed(assigned, 'sec_projects', ['a', 'ghost']);
    expect(layoutSidebarSections(items, stale).groups[0]?.hiddenIds).toEqual(['a']);
  });
});

describe('visibleSectionGroups', () => {
  test('空分组被剔除，有对话的分组保留且顺序不变', () => {
    let state = createSection(emptySidebarSections(), '甲', 'sec_a')!.state;
    state = createSection(state, '乙', 'sec_b')!.state;
    state = assignConversation(state, 'a', 'sec_b');
    const layout = layoutSidebarSections(items, state);
    expect(layout.groups.map((group) => group.id)).toEqual([
      'sec_b',
      'sec_a',
      UNASSIGNED_SECTION_ID,
    ]);
    const visible = visibleSectionGroups(layout.groups);
    expect(visible.map((group) => group.id)).toEqual(['sec_b', UNASSIGNED_SECTION_ID]);
    expect(visible[0]?.conversations.map((item) => item.id)).toEqual(['a']);
  });

  test('未指定为空时也剔除；全部为空返回空数组', () => {
    const created = createSection(emptySidebarSections(), '项目', 'sec_projects')!;
    const assigned = assignConversation(created.state, 'a', 'sec_projects');
    const layout = layoutSidebarSections([{ id: 'a' }], assigned);
    const visible = visibleSectionGroups(layout.groups);
    expect(visible.map((group) => group.id)).toEqual(['sec_projects']);
    expect(layout.groups.map((group) => group.id)).toEqual(['sec_projects', UNASSIGNED_SECTION_ID]);
    expect(visibleSectionGroups([])).toEqual([]);
  });

  test('不影响分组数据本身：空分组之后仍能重新出现', () => {
    const created = createSection(emptySidebarSections(), '项目', 'sec_projects')!;
    const before = JSON.stringify(created.state);
    expect(visibleSectionGroups(layoutSidebarSections([], created.state).groups)).toEqual([]);
    expect(JSON.stringify(created.state)).toBe(before);
    const assigned = assignConversation(created.state, 'a', 'sec_projects');
    expect(
      visibleSectionGroups(layoutSidebarSections(items, assigned).groups).map((group) => group.id),
    ).toEqual(['sec_projects', UNASSIGNED_SECTION_ID]);
  });
});

describe('分组变更', () => {
  test('空名称不建分组；名称去掉首尾空白并截断', () => {
    expect(createSection(emptySidebarSections(), '   ')).toBeNull();
    const created = createSection(
      emptySidebarSections(),
      `  ${'项'.repeat(SECTION_NAME_MAX + 5)}  `,
      'sec_long',
    );
    expect(created?.state.sections[0]?.name).toHaveLength(SECTION_NAME_MAX);
    expect(created?.state.order[0]).toBe('sec_long');
  });

  test('新建后立刻归入，并在目标折叠时展开', () => {
    const created = createSection(emptySidebarSections(), '项目', 'sec_projects')!;
    const folded = toggleSectionCollapsed(created.state, 'sec_projects', ['a']);
    const assigned = assignConversation(folded, 'a', 'sec_projects');
    expect(sectionIdOf(assigned, 'a')).toBe('sec_projects');
    expect(assigned.collapsed.sec_projects).toBeUndefined();
    expect(assigned.hiddenEntries.sec_projects).toBeUndefined();
  });

  test('未知分组与空对话 id 都不会制造归属', () => {
    const state = emptySidebarSections();
    expect(sectionIdOf(assignConversation(state, 'a', 'missing'), 'a')).toBe(UNASSIGNED_SECTION_ID);
    expect(assignConversation(state, '', 'missing').assignments).toEqual({});
  });

  test('移回未指定会清掉归属', () => {
    const created = createSection(emptySidebarSections(), '项目', 'sec_projects')!;
    const assigned = assignConversation(created.state, 'a', 'sec_projects');
    const back = assignConversation(assigned, 'a', UNASSIGNED_SECTION_ID);
    expect(back.assignments.a).toBeUndefined();
    expect(sectionIdOf(back, 'a')).toBe(UNASSIGNED_SECTION_ID);
  });

  test('重命名；未指定与空名称拒绝', () => {
    const created = createSection(emptySidebarSections(), '项目', 'sec_projects')!;
    expect(renameSection(created.state, UNASSIGNED_SECTION_ID, '别的')).toBeNull();
    expect(renameSection(created.state, 'sec_projects', '  ')).toBeNull();
    const renamed = renameSection(created.state, 'sec_projects', ' 客户 ');
    expect(renamed?.sections[0]?.name).toBe('客户');
  });

  test('删除分组后对话回到未指定；未指定删不掉', () => {
    const created = createSection(emptySidebarSections(), '项目', 'sec_projects')!;
    const assigned = assignConversation(created.state, 'a', 'sec_projects');
    const removed = deleteSection(assigned, 'sec_projects');
    expect(removed.sections).toEqual([]);
    expect(sectionIdOf(removed, 'a')).toBe(UNASSIGNED_SECTION_ID);
    expect(layoutSidebarSections(items, removed).showHeaders).toBe(false);
    expect(deleteSection(created.state, UNASSIGNED_SECTION_ID).sections).toHaveLength(1);
  });

  test('拖拽排序，插到自己下一项之前视为没动', () => {
    let state = createSection(emptySidebarSections(), '甲', 'sec_a')!.state;
    state = createSection(state, '乙', 'sec_b')!.state;
    expect(state.order).toEqual(['sec_b', 'sec_a', UNASSIGNED_SECTION_ID]);
    expect(isSectionMoveNoop(state.order, 'sec_b', 'sec_a')).toBe(true);
    const moved = moveSectionBefore(state, 'sec_a', null);
    expect(moved.order).toEqual(['sec_b', UNASSIGNED_SECTION_ID, 'sec_a']);
    expect(isSectionMoveNoop(moved.order, 'sec_a', null)).toBe(true);
    expect(moveSectionBefore(moved, 'sec_b', 'sec_a').order).toEqual([
      UNASSIGNED_SECTION_ID,
      'sec_b',
      'sec_a',
    ]);
  });
});

describe('清理与键盘排序', () => {
  function twoSections() {
    let state = createSection(emptySidebarSections(), '甲', 'sec_a')!.state;
    state = createSection(state, '乙', 'sec_b')!.state;
    state = assignConversation(state, 'a', 'sec_a');
    state = assignConversation(state, 'b', 'sec_b');
    return state;
  }

  test('unassignConversation 移回未指定但不展开它', () => {
    let state = twoSections();
    state = toggleSectionCollapsed(state, UNASSIGNED_SECTION_ID, ['b']);
    const back = unassignConversation(state, 'a');
    expect(sectionIdOf(back, 'a')).toBe(UNASSIGNED_SECTION_ID);
    expect(back.collapsed[UNASSIGNED_SECTION_ID]).toBe(true);
    expect(back.hiddenEntries[UNASSIGNED_SECTION_ID]).toEqual(['b']);
    // 对照：assignConversation 是用户的移动操作，会展开目标（折叠标记 + 隐藏集合一起清）
    expect(assignConversation(state, 'a', UNASSIGNED_SECTION_ID).collapsed).toEqual({});
    expect(assignConversation(state, 'a', UNASSIGNED_SECTION_ID).hiddenEntries).toEqual({});
    expect(unassignConversation(back, 'a').assignments).toEqual({ b: 'sec_b' });
  });

  test('删掉最后一个自定义分组时清掉未指定的折叠标记', () => {
    let state = createSection(emptySidebarSections(), '甲', 'sec_a')!.state;
    state = toggleSectionCollapsed(state, UNASSIGNED_SECTION_ID, ['a']);
    const removed = deleteSection(state, 'sec_a');
    expect(removed.collapsed).toEqual({});
    expect(removed.hiddenEntries).toEqual({});
    // 再建分组时未指定不会一出现就是收起的
    const again = createSection(removed, '乙', 'sec_b')!.state;
    expect(layoutSidebarSections(items, again).groups[1]?.collapsed).toBe(false);
    // 仍有其它分组时保留
    let two = twoSections();
    two = toggleSectionCollapsed(two, UNASSIGNED_SECTION_ID, ['a']);
    expect(deleteSection(two, 'sec_a').collapsed[UNASSIGNED_SECTION_ID]).toBe(true);
    expect(deleteSection(two, 'sec_a').hiddenEntries[UNASSIGNED_SECTION_ID]).toEqual(['a']);
  });

  test('sectionStepTarget 给出上移 / 下移的 beforeId，两端为 undefined', () => {
    const order = ['sec_b', 'sec_a', UNASSIGNED_SECTION_ID];
    expect(sectionStepTarget(order, 'sec_b', 'up')).toBeUndefined();
    expect(sectionStepTarget(order, 'sec_a', 'up')).toBe('sec_b');
    expect(sectionStepTarget(order, 'sec_b', 'down')).toBe(UNASSIGNED_SECTION_ID);
    expect(sectionStepTarget(order, 'sec_a', 'down')).toBeNull();
    expect(sectionStepTarget(order, UNASSIGNED_SECTION_ID, 'down')).toBeUndefined();
    expect(sectionStepTarget(order, 'missing', 'up')).toBeUndefined();

    const state = twoSections();
    const down = moveSectionBefore(
      state,
      'sec_b',
      sectionStepTarget(state.order, 'sec_b', 'down')!,
    );
    expect(down.order).toEqual(['sec_a', 'sec_b', UNASSIGNED_SECTION_ID]);
    const toEnd = moveSectionBefore(down, 'sec_b', sectionStepTarget(down.order, 'sec_b', 'down')!);
    expect(toEnd.order).toEqual(['sec_a', UNASSIGNED_SECTION_ID, 'sec_b']);
    const up = moveSectionBefore(toEnd, 'sec_b', sectionStepTarget(toEnd.order, 'sec_b', 'up')!);
    expect(up.order).toEqual(['sec_a', 'sec_b', UNASSIGNED_SECTION_ID]);
  });
});

describe('活动排序与置顶', () => {
  const active = [
    { id: 'a', lastMessageAt: 10 },
    { id: 'b', lastMessageAt: 40 },
    { id: 'c', lastMessageAt: 30 },
  ];

  test('组内按最后消息时间倒序；没有消息时用创建时间', () => {
    const items = [
      { id: 'old', lastMessageAt: 10 },
      { id: 'new', lastMessageAt: 40 },
      { id: 'fresh', createdAt: 50 },
      { id: 'never', createdAt: 1 },
    ];
    const layout = layoutSidebarSections(items, emptySidebarSections());
    expect(layout.groups[0]?.conversations.map((item) => item.id)).toEqual([
      'fresh',
      'new',
      'old',
      'never',
    ]);
  });

  test('置顶排在最前，多个置顶内部仍按时间倒序', () => {
    let state = togglePinned(emptySidebarSections(), 'a');
    state = togglePinned(state, 'c');
    expect(isConversationPinned(state, 'a')).toBe(true);
    const layout = layoutSidebarSections(active, state);
    expect(layout.groups[0]?.conversations.map((item) => item.id)).toEqual(['c', 'a', 'b']);
    // 取消置顶后回到活动时间顺序
    const unpinned = togglePinned(state, 'c');
    expect(
      layoutSidebarSections(active, unpinned).groups[0]?.conversations.map((i) => i.id),
    ).toEqual(['a', 'b', 'c']);
  });

  test('置顶只作用于所在分组，不改变分组归属', () => {
    let state = createSection(emptySidebarSections(), '甲', 'sec_a')!.state;
    state = assignConversation(state, 'a', 'sec_a');
    state = togglePinned(state, 'a');
    let layout = layoutSidebarSections(active, state);
    expect(layout.groups.map((group) => group.conversations.map((item) => item.id))).toEqual([
      ['a'],
      ['b', 'c'],
    ]);
    // 另一组的 c 置顶只影响它自己的组
    state = togglePinned(state, 'c');
    layout = layoutSidebarSections(active, state);
    expect(layout.groups.map((group) => group.conversations.map((item) => item.id))).toEqual([
      ['a'],
      ['c', 'b'],
    ]);
    expect(sectionIdOf(state, 'a')).toBe('sec_a');
  });

  test('活动时间相同时保持传入顺序（稳定排序）', () => {
    const items = [
      { id: 'a', lastMessageAt: 5 },
      { id: 'b', lastMessageAt: 5 },
      { id: 'c', lastMessageAt: 5 },
    ];
    expect(
      layoutSidebarSections(items, emptySidebarSections()).groups[0]?.conversations.map(
        (i) => i.id,
      ),
    ).toEqual(['a', 'b', 'c']);
  });

  test('togglePinned 忽略空 id', () => {
    const state = togglePinned(emptySidebarSections(), '');
    expect(state.pinned).toEqual({});
    expect(togglePinned(togglePinned(emptySidebarSections(), 'a'), 'b').pinned).toEqual({
      a: true,
      b: true,
    });
  });

  test('normalize 只保留值为 true 的置顶', () => {
    const state = normalizeSidebarSections({
      pinned: { a: true, b: false, c: 'yes', '': true, d: 1 },
    });
    expect(state.pinned).toEqual({ a: true });
  });
});

describe('normalizeSidebarSections', () => {
  test('非对象输入回到缺省', () => {
    for (const input of [null, undefined, 42, 'x', [], true]) {
      expect(normalizeSidebarSections(input)).toEqual(emptySidebarSections());
    }
  });

  test('丢掉坏条目、重复 id、未指定冒名与空名，名称去空白截断', () => {
    const state = normalizeSidebarSections({
      sections: [
        { id: 'sec_a', name: ' 甲 ' },
        { id: 'sec_a', name: '重复' },
        { id: UNASSIGNED_SECTION_ID, name: '冒名' },
        { id: 'sec_empty', name: '   ' },
        { id: '', name: '无 id' },
        { id: 'sec_num', name: 7 },
        null,
        'sec_str',
        { id: 'sec_long', name: '长'.repeat(SECTION_NAME_MAX + 3) },
      ],
    });
    expect(state.sections.map((section) => section.id)).toEqual(['sec_a', 'sec_long']);
    expect(state.sections[0]?.name).toBe('甲');
    expect(state.sections[1]?.name).toHaveLength(SECTION_NAME_MAX);
  });

  test('order 去重、丢未知 id、补齐遗漏的分组与未指定', () => {
    const state = normalizeSidebarSections({
      sections: [
        { id: 'sec_a', name: '甲' },
        { id: 'sec_b', name: '乙' },
      ],
      order: ['sec_b', 'sec_b', 'ghost', 3, UNASSIGNED_SECTION_ID, UNASSIGNED_SECTION_ID],
    });
    expect(state.order).toEqual(['sec_b', UNASSIGNED_SECTION_ID, 'sec_a']);
  });

  test('归属与折叠只保留指向已知分组的合法值', () => {
    const state = normalizeSidebarSections({
      sections: [{ id: 'sec_a', name: '甲' }],
      assignments: { a: 'sec_a', b: 'ghost', c: 5, '': 'sec_a', d: UNASSIGNED_SECTION_ID },
      // 旧版只有 collapsed=true、没有 hiddenEntries 的整组折叠按展开处理
      collapsed: { sec_a: true, ghost: true, [UNASSIGNED_SECTION_ID]: true, sec_b: 'yes' },
      hiddenEntries: {
        sec_a: ['a', 'a', ' ', 5],
        ghost: ['x'],
        [UNASSIGNED_SECTION_ID]: ['b'],
        sec_b: 'yes',
      },
    });
    expect(state.assignments).toEqual({ a: 'sec_a' });
    expect(state.collapsed).toEqual({ sec_a: true, [UNASSIGNED_SECTION_ID]: true });
    expect(state.hiddenEntries).toEqual({ sec_a: ['a'], [UNASSIGNED_SECTION_ID]: ['b'] });
    // 旧版整组折叠（只有 collapsed、无隐藏集合）→ 展开
    expect(normalizeSidebarSections({ collapsed: { sec_a: true } }).collapsed).toEqual({});
    expect(normalizeSidebarSections({ assignments: [], collapsed: null }).assignments).toEqual({});
  });
});

describe('按条折叠（hiddenEntries）', () => {
  function withSection() {
    return createSection(emptySidebarSections(), '项目', 'sec_a')!.state;
  }

  test('折叠写入隐藏集合；再点展开清空（collapsed 与 hiddenEntries 同置同清）', () => {
    const base = withSection();
    const folded = toggleSectionCollapsed(base, 'sec_a', ['a', 'b']);
    expect(folded.collapsed.sec_a).toBe(true);
    expect(hiddenEntryIds(folded, 'sec_a')).toEqual(['a', 'b']);
    const unfolded = toggleSectionCollapsed(folded, 'sec_a', ['a', 'b']);
    expect(unfolded.collapsed.sec_a).toBeUndefined();
    expect(unfolded.hiddenEntries.sec_a).toBeUndefined();
  });

  test('没有可隐藏条目时不进入折叠状态（不落空折叠标记）', () => {
    const base = withSection();
    const same = toggleSectionCollapsed(base, 'sec_a', []);
    expect(same.collapsed).toEqual({});
    expect(same.hiddenEntries).toEqual({});
    // 未知分组同样不动
    expect(toggleSectionCollapsed(base, 'ghost', ['a']).collapsed).toEqual({});
  });

  test('revealHiddenEntries：出现显示信号的条目从隐藏集合移除，其余保持隐藏', () => {
    const folded = toggleSectionCollapsed(withSection(), 'sec_a', ['a', 'b', 'c']);
    const revealed = revealHiddenEntries(folded, 'sec_a', ['b', 'not-hidden']);
    expect(hiddenEntryIds(revealed, 'sec_a')).toEqual(['a', 'c']);
    expect(revealed.collapsed.sec_a).toBe(true);
    // 无变化返回原引用（store 据此跳过写入）
    expect(revealHiddenEntries(revealed, 'sec_a', ['b'])).toBe(revealed);
    expect(revealHiddenEntries(folded, 'ghost', ['a'])).toBe(folded);
  });

  test('revealHiddenEntries：隐藏集合清空后折叠状态一并结束', () => {
    const folded = toggleSectionCollapsed(withSection(), 'sec_a', ['a']);
    const revealed = revealHiddenEntries(folded, 'sec_a', ['a']);
    expect(revealed.collapsed.sec_a).toBeUndefined();
    expect(revealed.hiddenEntries.sec_a).toBeUndefined();
  });

  test('陈旧隐藏 id（不在组内）：presentIds 交集为空时点击直接折叠，而不是先展开一次', () => {
    // hidden=['ghost']，ghost 已不在组内（已删 / 已移走）：界面是展开态
    const stale = toggleSectionCollapsed(withSection(), 'sec_a', ['ghost']);
    expect(stale.collapsed.sec_a).toBe(true);
    // 按 presentIds=['a','b'] 判定：交集为空 → 这一次点击是折叠，写入本次 hideIds 并丢掉陈旧 id
    const folded = toggleSectionCollapsed(stale, 'sec_a', ['a', 'b'], ['a', 'b']);
    expect(folded.collapsed.sec_a).toBe(true);
    expect(hiddenEntryIds(folded, 'sec_a')).toEqual(['a', 'b']);
    // 仍有有效隐藏条目时，presentIds 交集非空 → 点击是展开
    const unfolded = toggleSectionCollapsed(
      toggleSectionCollapsed(withSection(), 'sec_a', ['a', 'ghost']),
      'sec_a',
      ['a'],
      ['a'],
    );
    expect(unfolded.collapsed.sec_a).toBeUndefined();
    expect(unfolded.hiddenEntries.sec_a).toBeUndefined();
  });

  test('没有可隐藏条目时，陈旧隐藏 id 顺手清掉（不留与界面对不上的状态）', () => {
    const stale = toggleSectionCollapsed(withSection(), 'sec_a', ['ghost']);
    const cleaned = toggleSectionCollapsed(stale, 'sec_a', [], []);
    expect(cleaned.collapsed).toEqual({});
    expect(cleaned.hiddenEntries).toEqual({});
  });

  test('会话移出源分组时从源分组隐藏集合移除；集合清空同时结束折叠', () => {
    let state = withSection();
    state = createSection(state, '乙', 'sec_b')!.state;
    state = assignConversation(state, 'a', 'sec_a');
    state = assignConversation(state, 'b', 'sec_a');
    state = toggleSectionCollapsed(state, 'sec_a', ['a', 'b']);
    expect(hiddenEntryIds(state, 'sec_a')).toEqual(['a', 'b']);
    // 移走 b：源分组隐藏集合只留 a，目标分组展开
    const movedOne = assignConversation(state, 'b', 'sec_b');
    expect(hiddenEntryIds(movedOne, 'sec_a')).toEqual(['a']);
    expect(movedOne.collapsed.sec_a).toBe(true);
    // 再移走 a：源分组隐藏集合清空，折叠一并结束
    const movedAll = assignConversation(movedOne, 'a', 'sec_b');
    expect(movedAll.hiddenEntries.sec_a).toBeUndefined();
    expect(movedAll.collapsed.sec_a).toBeUndefined();
    // unassign（后台清理）同样从源分组隐藏集合移除
    let cleaned = withSection();
    cleaned = assignConversation(cleaned, 'a', 'sec_a');
    cleaned = toggleSectionCollapsed(cleaned, 'sec_a', ['a']);
    const unassigned = unassignConversation(cleaned, 'a');
    expect(unassigned.hiddenEntries.sec_a).toBeUndefined();
    expect(unassigned.collapsed.sec_a).toBeUndefined();
  });

  test('Connect 会话移出源分组时从源分组隐藏集合移除', () => {
    let state = withSection();
    state = createSection(state, '乙', 'sec_b')!.state;
    state = assignConnectConversation(state, 'c_im', 'sec_a');
    state = toggleSectionCollapsed(state, 'sec_a', ['c_im']);
    const moved = assignConnectConversation(state, 'c_im', 'sec_b');
    expect(moved.hiddenEntries.sec_a).toBeUndefined();
    expect(moved.collapsed.sec_a).toBeUndefined();
    expect(connectSectionIdOf(moved, 'c_im')).toBe('sec_b');
  });
});

describe('旧版 localStorage 导入', () => {
  test('读入时丢掉指向已删分组的归属，并补上缺失的未指定', () => {
    const storage = fakeStorage();
    const created = createSection(emptySidebarSections(), '项目', 'sec_projects')!;
    const assigned = assignConversation(created.state, 'a', 'sec_projects');
    storage.setItem(SIDEBAR_SECTIONS_STORAGE_KEY, JSON.stringify(assigned));
    const raw = JSON.parse(storage.store.get(SIDEBAR_SECTIONS_STORAGE_KEY) ?? '{}') as {
      assignments: Record<string, string>;
      order: string[];
    };
    raw.assignments.ghost = 'missing';
    raw.order = raw.order.filter((id) => id !== UNASSIGNED_SECTION_ID);
    storage.setItem(SIDEBAR_SECTIONS_STORAGE_KEY, JSON.stringify(raw));

    const loaded = loadSidebarSections(storage);
    expect(loaded.assignments.ghost).toBeUndefined();
    expect(loaded.assignments.a).toBe('sec_projects');
    expect(loaded.order).toContain(UNASSIGNED_SECTION_ID);
    expect(loaded.sections[0]?.name).toBe('项目');
  });

  test('损坏的存储、空存储、抛错都回到缺省', () => {
    expect(loadSidebarSections(null).order).toEqual([UNASSIGNED_SECTION_ID]);
    expect(loadSidebarSections(fakeStorage()).sections).toEqual([]);
    expect(
      loadSidebarSections(fakeStorage({ [SIDEBAR_SECTIONS_STORAGE_KEY]: 'not-json' })).sections,
    ).toEqual([]);
    expect(normalizeSidebarSections([1, 2]).order).toEqual([UNASSIGNED_SECTION_ID]);
    const throwing: SectionStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    expect(loadSidebarSections(throwing).sections).toEqual([]);
    expect(() => clearLegacySidebarSections(throwing)).not.toThrow();
    expect(() => clearLegacySidebarSections(null)).not.toThrow();
  });

  test('导入成功后删键；全空状态不触发导入', () => {
    const storage = fakeStorage({ [SIDEBAR_SECTIONS_STORAGE_KEY]: '{"sections":[]}' });
    expect(hasSidebarState(emptySidebarSections())).toBe(false);
    expect(hasSidebarState(createSection(emptySidebarSections(), '甲', 'sec_a')!.state)).toBe(true);
    expect(hasSidebarState(togglePinned(emptySidebarSections(), 'a'))).toBe(true);
    clearLegacySidebarSections(storage);
    expect(storage.store.has(SIDEBAR_SECTIONS_STORAGE_KEY)).toBe(false);
  });
});

describe('分组负责人（leaders）归一与清理', () => {
  test('缺省为空对象；只保留已知命名分组的合法负责人，去空白并按 Bot 去重', () => {
    expect(emptySidebarSections().leaders).toEqual({});
    expect(normalizeSidebarSections({ sections: [{ id: 'sec_a', name: '甲' }] }).leaders).toEqual(
      {},
    );
    const state = normalizeSidebarSections({
      sections: [
        { id: 'sec_a', name: '甲' },
        { id: 'sec_b', name: '乙' },
      ],
      leaders: {
        sec_a: ' bot_1 ',
        sec_b: 'bot_1',
        ghost: 'bot_2',
        [UNASSIGNED_SECTION_ID]: 'bot_3',
        sec_missing: 7,
      },
    });
    expect(state.leaders).toEqual({ sec_a: 'bot_1' });
  });

  test('删除分组时一并丢掉该分组负责人', () => {
    const created = createSection(emptySidebarSections(), '甲', 'sec_a')!;
    const withLeader = normalizeSidebarSections({
      ...created.state,
      assignments: { a: 'sec_a' },
      leaders: { sec_a: 'bot_1' },
    });
    expect(withLeader.leaders).toEqual({ sec_a: 'bot_1' });
    const removed = deleteSection(withLeader, 'sec_a');
    expect(removed.leaders).toEqual({});
    expect(removed.assignments).toEqual({});
  });
});

describe('按条折叠流程（信号 → 隐藏集合 → 布局）', () => {
  const sig = (id: string, overrides: Partial<Omit<FoldSignal, 'id'>> = {}): FoldSignal => ({
    id,
    unread: false,
    runningTask: false,
    active: false,
    ...overrides,
  });
  const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

  function baseState() {
    let state = createSection(emptySidebarSections(), '项目', 'sec_p')!.state;
    for (const id of ['a', 'b', 'c']) state = assignConversation(state, id, 'sec_p');
    return state;
  }

  test('折叠只隐藏符合条件的条目；之后变安静的不自动折回，隐藏条目有信号立刻恢复', () => {
    let state = baseState();
    // 折叠当时：a 安静、b 有未读、c 是当前打开
    const signals = [sig('a'), sig('b', { unread: true }), sig('c', { active: true })];
    state = toggleSectionCollapsed(state, 'sec_p', foldHideIds(signals));
    expect(hiddenEntryIds(state, 'sec_p')).toEqual(['a']);
    let group = layoutSidebarSections(items, state).groups.find((g) => g.id === 'sec_p')!;
    // 标题计数口径：隐藏数 1（不是总数 3）；count 仍是总数
    expect(group.hiddenIds).toEqual(['a']);
    expect(group.count).toBe(3);

    // b 看了（无未读）、c 关了（非当前打开）：若此刻重新折叠会把 b、c 也隐藏，
    // 但状态不被自动重算——已显示的条目不会自动折回
    const quietSignals = [sig('a'), sig('b'), sig('c')];
    expect(foldHideIds(quietSignals)).toEqual(['a', 'b', 'c']);
    expect(hiddenEntryIds(state, 'sec_p')).toEqual(['a']);
    expect(
      layoutSidebarSections(items, state).groups.find((g) => g.id === 'sec_p')!.hiddenIds,
    ).toEqual(['a']);

    // a 来了新消息：从隐藏集合移除，其余不变
    const nextSignals = [sig('a', { unread: true }), sig('b', { runningTask: true }), sig('c')];
    const reveal = foldRevealIds(hiddenEntryIds(state, 'sec_p'), nextSignals);
    expect(reveal).toEqual(['a']);
    state = revealHiddenEntries(state, 'sec_p', reveal);
    expect(hiddenEntryIds(state, 'sec_p')).toEqual([]);
    // 隐藏集合空了 → 折叠状态一并结束
    group = layoutSidebarSections(items, state).groups.find((g) => g.id === 'sec_p')!;
    expect(group.collapsed).toBe(false);
  });

  test('展开后再折叠：按新信号重新计算隐藏集合', () => {
    let state = baseState();
    state = toggleSectionCollapsed(state, 'sec_p', ['a', 'b', 'c']);
    // 点展开：清空隐藏集合
    state = toggleSectionCollapsed(state, 'sec_p');
    expect(hiddenEntryIds(state, 'sec_p')).toEqual([]);
    expect(state.collapsed.sec_p).toBeUndefined();
    // 此时只剩 b 安静，再点折叠只隐藏 b
    const signals = [sig('a', { unread: true }), sig('b'), sig('c', { active: true })];
    state = toggleSectionCollapsed(state, 'sec_p', foldHideIds(signals));
    expect(hiddenEntryIds(state, 'sec_p')).toEqual(['b']);
    expect(
      layoutSidebarSections(items, state).groups.find((g) => g.id === 'sec_p')!.hiddenIds,
    ).toEqual(['b']);
  });
});
