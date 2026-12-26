import { describe, expect, it } from 'vitest';
import {
  closeActionFor,
  LAYER_SELECTORS,
  resolveSwipeLayerElements,
  swipeUnderlayKind,
  topSwipeLayerKind,
  type LayerFlags,
} from './layer-stack';

/**
 * 移动端返回栈（左缘跟手返回 / 系统返回 / UI 返回共用）：
 * 会话内打开的任务详情等二级页必须先关闭回对话，而不是把整层会话详情关掉退回列表。
 */

const base: LayerFlags = {
  narrow: true,
  searchOpen: false,
  narrowSettingsOpen: false,
  botDetailOpen: false,
  detailLayerOpen: true,
  gitDiffOpen: false,
  taskDetailOpen: false,
  messageViewerOpen: false,
  reportViewerOpen: false,
  tableViewerOpen: false,
  delegationDetailOpen: false,
  botPairOpen: false,
  composingProject: false,
  teamBotCreate: false,
  hasCurrentConversation: true,
};

describe('topSwipeLayerKind / swipeUnderlayKind', () => {
  it('任务详情打开时，手势目标是任务详情，底层是对话内容', () => {
    const flags = { ...base, taskDetailOpen: true };
    expect(topSwipeLayerKind(flags)).toBe('taskDetail');
    expect(swipeUnderlayKind('taskDetail', flags)).toBe('chat');
  });

  it('没有二级页时，手势目标仍是会话详情层，底层是对话列表', () => {
    expect(topSwipeLayerKind(base)).toBe('chatDetail');
    expect(swipeUnderlayKind('chatDetail', base)).toBe('chatList');
  });

  it('委派详情里的任务详情：底层回到委派详情，再关委派详情才回对话', () => {
    const flags = { ...base, delegationDetailOpen: true, taskDetailOpen: true };
    expect(topSwipeLayerKind(flags)).toBe('taskDetail');
    expect(swipeUnderlayKind('taskDetail', flags)).toBe('delegationDetail');
    expect(swipeUnderlayKind('delegationDetail', flags)).toBe('chat');
  });

  it('Git diff 叠在任务详情 / 委派详情之上，关闭后逐层回落', () => {
    const onTask = { ...base, taskDetailOpen: true, gitDiffOpen: true };
    expect(topSwipeLayerKind(onTask)).toBe('gitDiff');
    expect(swipeUnderlayKind('gitDiff', onTask)).toBe('taskDetail');

    const onDelegation = { ...base, delegationDetailOpen: true, gitDiffOpen: true };
    expect(swipeUnderlayKind('gitDiff', onDelegation)).toBe('delegationDetail');

    const chatOnly = { ...base, gitDiffOpen: true };
    expect(swipeUnderlayKind('gitDiff', chatOnly)).toBe('chat');
  });

  it('全屏消息查看打开时，手势目标是消息浮层，底层回到对话内容（委派详情里则回委派详情）', () => {
    const flags = { ...base, messageViewerOpen: true };
    expect(topSwipeLayerKind(flags)).toBe('messageViewer');
    expect(swipeUnderlayKind('messageViewer', flags)).toBe('chat');
    expect(closeActionFor(flags)).toBe('messageViewer');

    const fromDelegation = {
      ...base,
      delegationDetailOpen: true,
      messageViewerOpen: true,
    };
    expect(topSwipeLayerKind(fromDelegation)).toBe('messageViewer');
    expect(swipeUnderlayKind('messageViewer', fromDelegation)).toBe('delegationDetail');
    expect(closeActionFor(fromDelegation)).toBe('messageViewer');
    expect(closeActionFor({ ...fromDelegation, messageViewerOpen: false })).toBe(
      'delegationDetail',
    );
  });

  it('报告阅读浮层与消息全屏查看同级：手势目标是自己，底层回到对话或委派详情', () => {
    const flags = { ...base, reportViewerOpen: true };
    expect(topSwipeLayerKind(flags)).toBe('reportViewer');
    expect(swipeUnderlayKind('reportViewer', flags)).toBe('chat');
    expect(closeActionFor(flags)).toBe('reportViewer');

    const fromDelegation = { ...base, delegationDetailOpen: true, reportViewerOpen: true };
    expect(topSwipeLayerKind(fromDelegation)).toBe('reportViewer');
    expect(swipeUnderlayKind('reportViewer', fromDelegation)).toBe('delegationDetail');
  });

  it('表格全屏查看叠在最上层：底层回到打开它的那一层（消息全屏 / 任务详情 / 对话）', () => {
    const fromChat = { ...base, tableViewerOpen: true };
    expect(topSwipeLayerKind(fromChat)).toBe('tableViewer');
    expect(swipeUnderlayKind('tableViewer', fromChat)).toBe('chat');
    expect(closeActionFor(fromChat)).toBe('tableViewer');

    const fromMessage = { ...base, messageViewerOpen: true, tableViewerOpen: true };
    expect(topSwipeLayerKind(fromMessage)).toBe('tableViewer');
    expect(swipeUnderlayKind('tableViewer', fromMessage)).toBe('messageViewer');

    const fromTask = { ...base, taskDetailOpen: true, tableViewerOpen: true };
    expect(topSwipeLayerKind(fromTask)).toBe('tableViewer');
    expect(swipeUnderlayKind('tableViewer', fromTask)).toBe('taskDetail');

    const fromDelegation = { ...base, delegationDetailOpen: true, tableViewerOpen: true };
    expect(swipeUnderlayKind('tableViewer', fromDelegation)).toBe('delegationDetail');
  });

  it('全局浮层仍然优先于会话内二级页', () => {
    const flags = {
      ...base,
      searchOpen: true,
      narrowSettingsOpen: true,
      botDetailOpen: true,
      taskDetailOpen: true,
    };
    expect(topSwipeLayerKind(flags)).toBe('search');
    expect(topSwipeLayerKind({ ...flags, searchOpen: false })).toBe('settings');
    expect(topSwipeLayerKind({ ...flags, searchOpen: false, narrowSettingsOpen: false })).toBe(
      'botDetail',
    );
  });

  it('宽屏 / 无层打开时不返回手势目标', () => {
    expect(topSwipeLayerKind({ ...base, narrow: false, taskDetailOpen: true })).toBeNull();
    expect(
      topSwipeLayerKind({ ...base, detailLayerOpen: false, hasCurrentConversation: false }),
    ).toBeNull();
  });

  it('新建项目等占位态仍把整层会话详情作为手势目标（由关闭动作取消占位）', () => {
    const flags = {
      ...base,
      composingProject: true,
      hasCurrentConversation: false,
    };
    expect(topSwipeLayerKind(flags)).toBe('chatDetail');
  });
});

describe('closeActionFor', () => {
  it('任务详情打开的会话：先关任务详情（与左上角返回一致），不是离开会话', () => {
    const flags = { ...base, taskDetailOpen: true };
    expect(closeActionFor(flags)).toBe('taskDetail');
  });

  it('Bot 配对会话详情（D157）单独打开时先关它，再回会话详情', () => {
    const flags = { ...base, botPairOpen: true, taskDetailOpen: true };
    expect(topSwipeLayerKind(flags)).toBe('taskDetail');
    expect(swipeUnderlayKind('taskDetail', flags)).toBe('botPair');
    expect(closeActionFor(flags)).toBe('taskDetail');
    expect(closeActionFor({ ...flags, taskDetailOpen: false })).toBe('botPair');
    expect(swipeUnderlayKind('botPair', flags)).toBe('chat');
  });

  it('任务详情 → 委派详情 → 会话详情逐层关闭', () => {
    const taskOnDelegation = { ...base, delegationDetailOpen: true, taskDetailOpen: true };
    expect(closeActionFor(taskOnDelegation)).toBe('taskDetail');
    expect(closeActionFor({ ...taskOnDelegation, taskDetailOpen: false })).toBe('delegationDetail');
    expect(
      closeActionFor({
        ...taskOnDelegation,
        taskDetailOpen: false,
        delegationDetailOpen: false,
      }),
    ).toBe('leaveConversation');
  });

  it('Git diff 最优先，其次任务详情、委派详情', () => {
    const flags = {
      ...base,
      gitDiffOpen: true,
      taskDetailOpen: true,
      delegationDetailOpen: true,
    };
    expect(closeActionFor(flags)).toBe('gitDiff');
    expect(closeActionFor({ ...flags, gitDiffOpen: false })).toBe('taskDetail');
    expect(closeActionFor({ ...flags, gitDiffOpen: false, taskDetailOpen: false })).toBe(
      'delegationDetail',
    );
  });

  it('搜索 / 设置 / Bot 详情优先于会话内二级页', () => {
    expect(closeActionFor({ ...base, searchOpen: true, taskDetailOpen: true })).toBe('search');
    expect(closeActionFor({ ...base, narrowSettingsOpen: true, taskDetailOpen: true })).toBe(
      'settings',
    );
    expect(closeActionFor({ ...base, botDetailOpen: true, taskDetailOpen: true })).toBe(
      'botDetail',
    );
  });

  it('没有二级页时保持原行为：先取消占位，再离开会话', () => {
    expect(closeActionFor({ ...base, composingProject: true })).toBe('cancelProjectCompose');
    expect(closeActionFor({ ...base, teamBotCreate: true })).toBe('cancelTeamBotCreate');
    expect(closeActionFor(base)).toBe('leaveConversation');
    expect(closeActionFor({ ...base, hasCurrentConversation: false })).toBeNull();
  });
});

/**
 * 最小 DOM 替身：按 data-testid 选择器从根向下查元素（querySelector 只查后代，
 * 与浏览器一致，不包含自身）。
 */
class FakeNode {
  children: FakeNode[] = [];
  constructor(readonly selector: string) {}
  append(...nodes: FakeNode[]): FakeNode {
    this.children.push(...nodes);
    return this;
  }
  querySelector(selector: string): FakeNode | null {
    for (const child of this.children) {
      if (child.selector === selector) return child;
      const nested = child.querySelector(selector);
      if (nested !== null) return nested;
    }
    return null;
  }
}

/**
 * 窄屏对话栈的 DOM 结构：narrow-shell 下并列 narrow-list-layer 与窄屏详情层
 * narrow-detail-layer；对话内容与二级页覆盖层都在详情层内。
 */
function buildNarrowDom(
  options: {
    task?: boolean;
    delegation?: boolean;
    gitDiff?: boolean;
    messageViewer?: boolean;
  } = {},
) {
  const listLayer = new FakeNode(LAYER_SELECTORS.chatList);
  const chatView = new FakeNode(LAYER_SELECTORS.chat);
  const detailRoot = new FakeNode(LAYER_SELECTORS.chatDetail).append(chatView);
  if (options.delegation) detailRoot.append(new FakeNode(LAYER_SELECTORS.delegationDetail));
  if (options.messageViewer) detailRoot.append(new FakeNode(LAYER_SELECTORS.messageViewer));
  if (options.task) detailRoot.append(new FakeNode(LAYER_SELECTORS.taskDetail));
  if (options.gitDiff) detailRoot.append(new FakeNode(LAYER_SELECTORS.gitDiff));
  const narrowShell = new FakeNode(LAYER_SELECTORS.narrowShell).append(listLayer, detailRoot);
  // 看板等其它面板里也可能有同名任务详情视图，解析时不能被命中。
  const decoyTask = new FakeNode(LAYER_SELECTORS.taskDetail);
  const outer = new FakeNode(':root').append(decoyTask, narrowShell);
  const find = (selector: string): FakeNode | null => outer.querySelector(selector);
  return { detailRoot, listLayer, chatView, decoyTask, find };
}

describe('resolveSwipeLayerElements（手势目标 DOM 解析）', () => {
  it('会话详情层本身是手势目标，底层是对话列表（不再往自己后代里查自己）', () => {
    const { detailRoot, listLayer, find } = buildNarrowDom();
    const resolved = resolveSwipeLayerElements(base, find);
    expect(resolved?.kind).toBe('chatDetail');
    expect(resolved?.target).toBe(detailRoot);
    expect(resolved?.underlay).toBe(listLayer);
  });

  it('任务详情打开时目标是任务详情，底层是对话内容', () => {
    const { detailRoot, chatView, find } = buildNarrowDom({ task: true });
    const resolved = resolveSwipeLayerElements({ ...base, taskDetailOpen: true }, find);
    expect(resolved?.kind).toBe('taskDetail');
    expect(resolved?.target).toBe(detailRoot.querySelector(LAYER_SELECTORS.taskDetail));
    expect(resolved?.underlay).toBe(chatView);
  });

  it('全屏消息查看打开时目标是消息浮层，底层是对话内容；在委派详情上则露出委派详情', () => {
    const chatDom = buildNarrowDom({ messageViewer: true });
    const resolved = resolveSwipeLayerElements({ ...base, messageViewerOpen: true }, chatDom.find);
    expect(resolved?.kind).toBe('messageViewer');
    expect(resolved?.target).toBe(chatDom.detailRoot.querySelector(LAYER_SELECTORS.messageViewer));
    expect(resolved?.underlay).toBe(chatDom.chatView);

    const delegationDom = buildNarrowDom({ delegation: true, messageViewer: true });
    const fromDelegation = resolveSwipeLayerElements(
      { ...base, delegationDetailOpen: true, messageViewerOpen: true },
      delegationDom.find,
    );
    expect(fromDelegation?.kind).toBe('messageViewer');
    expect(fromDelegation?.underlay).toBe(
      delegationDom.detailRoot.querySelector(LAYER_SELECTORS.delegationDetail),
    );
  });

  it('连续路径：任务详情滑回对话后，第二次手势能解析到会话详情层回列表', () => {
    const { detailRoot, listLayer, find } = buildNarrowDom({ task: true });
    // 第一次手势：目标是任务详情（与 closeActionFor 同源）
    const withTask = resolveSwipeLayerElements({ ...base, taskDetailOpen: true }, find);
    expect(withTask?.kind).toBe('taskDetail');
    expect(closeActionFor({ ...base, taskDetailOpen: true })).toBe('taskDetail');
    // 任务详情关闭后覆盖层卸载，会话详情层本身仍在 DOM 中
    detailRoot.children = detailRoot.children.filter(
      (child) => child.selector !== LAYER_SELECTORS.taskDetail,
    );
    // 第二次手势必须解析到会话详情层本身（而不是在详情层内部继续查自己导致 null）
    const afterTaskClosed = resolveSwipeLayerElements(base, find);
    expect(afterTaskClosed?.kind).toBe('chatDetail');
    expect(afterTaskClosed?.target).toBe(detailRoot);
    expect(afterTaskClosed?.underlay).toBe(listLayer);
    expect(closeActionFor(base)).toBe('leaveConversation');
  });

  it('委派详情 + 任务详情 + Git diff 叠放时逐层回落', () => {
    const dom = buildNarrowDom({ delegation: true, task: true, gitDiff: true });
    const all = { ...base, delegationDetailOpen: true, taskDetailOpen: true, gitDiffOpen: true };
    const top = resolveSwipeLayerElements(all, dom.find);
    expect(top?.kind).toBe('gitDiff');
    expect(top?.underlay).toBe(dom.detailRoot.querySelector(LAYER_SELECTORS.taskDetail));

    const onTask = resolveSwipeLayerElements({ ...all, gitDiffOpen: false }, dom.find);
    expect(onTask?.kind).toBe('taskDetail');
    expect(onTask?.underlay).toBe(dom.detailRoot.querySelector(LAYER_SELECTORS.delegationDetail));

    const onDelegation = resolveSwipeLayerElements(
      { ...all, gitDiffOpen: false, taskDetailOpen: false },
      dom.find,
    );
    expect(onDelegation?.kind).toBe('delegationDetail');
    expect(onDelegation?.underlay).toBe(dom.chatView);

    const chatOnly = resolveSwipeLayerElements(base, dom.find);
    expect(chatOnly?.kind).toBe('chatDetail');
    expect(chatOnly?.target).toBe(dom.detailRoot);
    expect(chatOnly?.underlay).toBe(dom.listLayer);
  });

  it('二级页只在会话详情层内查找，不命中外部的同名视图', () => {
    const dom = buildNarrowDom();
    // 只有外部看板里有 task-run-view、详情层内没有：按标志找不到时返回 null
    const missing = resolveSwipeLayerElements({ ...base, taskDetailOpen: true }, dom.find);
    expect(missing).toBeNull();
    // 没有二级页标志时仍解析会话详情层，不受外部同名视图干扰
    const resolved = resolveSwipeLayerElements(base, dom.find);
    expect(resolved?.target).toBe(dom.detailRoot);
    expect(resolved?.target).not.toBe(dom.decoyTask);
  });

  it('搜索 / 设置 / Bot 详情层优先，且底层取视觉紧邻层', () => {
    const shell = new FakeNode(LAYER_SELECTORS.narrowShell);
    const botDetail = new FakeNode(LAYER_SELECTORS.botDetail);
    const settings = new FakeNode(LAYER_SELECTORS.settings);
    const search = new FakeNode(LAYER_SELECTORS.search);
    const outer = new FakeNode(':root').append(shell, botDetail, settings, search);
    const find = (selector: string): FakeNode | null => outer.querySelector(selector);
    const flags = {
      ...base,
      searchOpen: true,
      narrowSettingsOpen: true,
      botDetailOpen: true,
      taskDetailOpen: true,
    };
    const top = resolveSwipeLayerElements(flags, find);
    expect(top?.kind).toBe('search');
    expect(top?.target).toBe(search);
    expect(top?.underlay).toBe(settings);

    const settingsLayer = resolveSwipeLayerElements({ ...flags, searchOpen: false }, find);
    expect(settingsLayer?.kind).toBe('settings');
    expect(settingsLayer?.target).toBe(settings);
    expect(settingsLayer?.underlay).toBe(botDetail);

    const botDetailLayer = resolveSwipeLayerElements(
      { ...flags, searchOpen: false, narrowSettingsOpen: false },
      find,
    );
    expect(botDetailLayer?.kind).toBe('botDetail');
    expect(botDetailLayer?.target).toBe(botDetail);
    expect(botDetailLayer?.underlay).toBe(shell);
  });

  it('宽屏 / 层已关闭时无手势目标', () => {
    const dom = buildNarrowDom();
    expect(resolveSwipeLayerElements({ ...base, narrow: false }, dom.find)).toBeNull();
    expect(
      resolveSwipeLayerElements(
        { ...base, detailLayerOpen: false, hasCurrentConversation: false },
        dom.find,
      ),
    ).toBeNull();
  });
});
