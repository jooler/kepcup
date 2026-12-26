import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 隐藏前移走焦点：给容器加 `inert` + `aria-hidden` 时，如果内部还有焦点元素，
 * Chromium 会报 "Blocked aria-hidden on an element because its descendant retained
 * focus"（对话区 / 报告浮层 / 任务页等下层被覆盖时）。这里覆盖：
 * - releaseFocusBeforeHide / restoreFocusAfterOverlay 的行为；
 * - 各覆盖层 store 打开前 blur 当前焦点、显式关闭时归还；
 * - ChatsArea / CardChat / NarrowShell 的 inert + aria-hidden 隔离仍在（不靠删属性绕过）。
 */

const rpc = vi.hoisted(() => ({
  call: async (method: string): Promise<unknown> => {
    if (method === 'tasks.get') return { task: null };
    if (method === 'delegations.get') return { delegation: null };
    if (method === 'conversations.listPairs') return { conversations: [] };
    return {};
  },
}));

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    coreStatus: null,
    onEvent: () => () => undefined,
    onConnected: () => () => undefined,
    call: (method: string) => rpc.call(method),
  },
}));

vi.mock('$lib/rpc/connections.svelte', () => ({
  connections: {
    get: () => ({
      call: (method: string) => rpc.call(method),
      onEvent: () => () => undefined,
      onConnected: () => () => undefined,
    }),
  },
  parseRefKey: (key: string) => {
    const separator = key.indexOf('::');
    return separator <= 0
      ? null
      : { source: key.slice(0, separator), id: key.slice(separator + 2) };
  },
  refKey: (ref: { source: string; id: string }) => `${ref.source}::${ref.id}`,
}));

const { releaseFocusBeforeHide, restoreFocusAfterOverlay } = await import('./focus-release');
const { messageViewer } = await import('./features/chats/message-viewer.svelte');
const { reportViewer } = await import('./features/present/report-viewer.svelte');
const { gitDiff } = await import('./stores/git-diff.svelte');
const { delegations } = await import('./stores/delegations.svelte');
const { botPairs } = await import('./stores/bot-pairs.svelte');
const { tasks } = await import('./stores/tasks.svelte');

class FakeHTMLElement {
  isConnected = true;
  blurs = 0;
  focusCalls: Array<{ preventScroll?: boolean } | undefined> = [];
  readonly #inside = new Set<unknown>([this]);

  /** 让 contains(child) 为 true（模拟子树）。 */
  adopt(child: FakeHTMLElement): void {
    this.#inside.add(child);
  }

  contains(node: unknown): boolean {
    return this.#inside.has(node);
  }

  blur(): void {
    this.blurs += 1;
    if (focusDoc.activeElement === (this as unknown)) focusDoc.activeElement = focusDoc.body;
  }

  focus(options?: { preventScroll?: boolean }): void {
    this.focusCalls.push(options);
    focusDoc.activeElement = this as unknown as FakeHTMLElement;
  }
}

let focusDoc: { activeElement: FakeHTMLElement; body: FakeHTMLElement };

function focused(): FakeHTMLElement {
  return focusDoc.activeElement;
}

function setFocused(element: FakeHTMLElement): void {
  focusDoc.activeElement = element;
}

const flushTimer = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  const body = new FakeHTMLElement();
  focusDoc = { activeElement: body, body };
  vi.stubGlobal('HTMLElement', FakeHTMLElement);
  vi.stubGlobal('document', focusDoc);
});

afterEach(() => {
  messageViewer.close();
  reportViewer.close();
  gitDiff.close();
  delegations.closeDetail();
  botPairs.close();
  tasks.closeDetail();
  vi.unstubAllGlobals();
});

describe('releaseFocusBeforeHide', () => {
  it('blur 当前焦点元素并返回它，焦点落回 body', () => {
    const trigger = new FakeHTMLElement();
    setFocused(trigger);
    expect(releaseFocusBeforeHide()).toBe(trigger);
    expect(trigger.blurs).toBe(1);
    expect(focused()).toBe(focusDoc.body);
  });

  it('焦点本来就在 body 上时不处理', () => {
    expect(releaseFocusBeforeHide()).toBeNull();
    expect(focusDoc.body.blurs).toBe(0);
  });

  it('给了 container 时只移走它内部的焦点', () => {
    const layer = new FakeHTMLElement();
    const inside = new FakeHTMLElement();
    const outside = new FakeHTMLElement();
    layer.adopt(inside);

    setFocused(outside);
    expect(releaseFocusBeforeHide(layer as unknown as Element)).toBeNull();
    expect(outside.blurs).toBe(0);
    expect(focused()).toBe(outside);

    setFocused(inside);
    expect(releaseFocusBeforeHide(layer as unknown as Element)).toBe(inside);
    expect(inside.blurs).toBe(1);
    expect(focused()).toBe(focusDoc.body);
  });

  it('没有 DOM 时返回 null', () => {
    vi.unstubAllGlobals();
    expect(releaseFocusBeforeHide()).toBeNull();
  });
});

describe('restoreFocusAfterOverlay', () => {
  it('把焦点还给仍在 DOM 里的触发元素（preventScroll）', async () => {
    const trigger = new FakeHTMLElement();
    restoreFocusAfterOverlay(trigger as unknown as HTMLElement);
    await flushTimer();
    expect(focused()).toBe(trigger);
    expect(trigger.focusCalls).toEqual([{ preventScroll: true }]);
  });

  it('触发元素已断开连接时跳过', async () => {
    const trigger = new FakeHTMLElement();
    trigger.isConnected = false;
    restoreFocusAfterOverlay(trigger as unknown as HTMLElement);
    await flushTimer();
    expect(trigger.focusCalls).toEqual([]);
    expect(focused()).toBe(focusDoc.body);
  });
});

describe('覆盖层 store：隐藏前移走焦点，关闭时归还', () => {
  it('报告阅读浮层：show 时 blur 封面卡，close 时还给封面卡', async () => {
    const cover = new FakeHTMLElement();
    setFocused(cover);
    reportViewer.show({
      messageId: 'msg_1',
      messageSeq: 1,
      conversationId: 'conv_1',
      session: { conversationId: 'conv_1' },
      host: 'chats',
      report: { title: '报告', summary: '摘要', sections: [] },
    });
    expect(cover.blurs).toBe(1);
    expect(focused()).toBe(focusDoc.body);

    reportViewer.close();
    await flushTimer();
    expect(focused()).toBe(cover);
  });

  it('消息全屏查看：show 时 blur 触发元素，close 时归还', async () => {
    const trigger = new FakeHTMLElement();
    setFocused(trigger);
    messageViewer.show({
      messageId: 'msg_1',
      conversationId: 'conv_1',
      session: { conversationId: 'conv_1' },
      host: 'chats',
      title: '数字员工',
      role: 'bot',
      content: '正文',
      mentions: [],
    });
    expect(trigger.blurs).toBe(1);
    expect(focused()).toBe(focusDoc.body);

    messageViewer.close();
    await flushTimer();
    expect(focused()).toBe(trigger);
  });

  it('任务详情：openDetail 先移走焦点（含显式 trigger），显式返回时归还', async () => {
    const trigger = new FakeHTMLElement();
    setFocused(trigger);
    tasks.openDetail('task_1', trigger as unknown as HTMLElement, 'conv_1');
    expect(trigger.blurs).toBe(1);
    expect(focused()).toBe(focusDoc.body);

    tasks.closeDetail({ restoreFocus: true });
    await flushTimer();
    expect(focused()).toBe(trigger);
  });

  it('Git diff：open 移走焦点，显式关闭时归还', async () => {
    const trigger = new FakeHTMLElement();
    setFocused(trigger);
    gitDiff.open(
      {
        kind: 'status',
        source: 'local',
        conversationId: 'conv_1',
        path: 'a.ts',
        originalPath: null,
        status: 'modified',
        staged: false,
      },
      trigger as unknown as HTMLElement,
    );
    expect(trigger.blurs).toBe(1);
    expect(focused()).toBe(focusDoc.body);

    gitDiff.close({ restoreFocus: true });
    await flushTimer();
    expect(focused()).toBe(trigger);
  });

  it('委派详情：openDetail 移走焦点，显式关闭时归还', async () => {
    const pill = new FakeHTMLElement();
    setFocused(pill);
    delegations.openDetail('dlg_1');
    expect(pill.blurs).toBe(1);
    expect(focused()).toBe(focusDoc.body);

    delegations.closeDetail({ restoreFocus: true });
    await flushTimer();
    expect(focused()).toBe(pill);
  });

  it('Bot 对话详情：open 移走焦点，显式关闭时归还', async () => {
    const item = new FakeHTMLElement();
    setFocused(item);
    botPairs.open('conv_pair');
    expect(item.blurs).toBe(1);
    expect(focused()).toBe(focusDoc.body);

    botPairs.close({ restoreFocus: true });
    await flushTimer();
    expect(focused()).toBe(item);
  });

  it('未显式要求返回时（例如切会话关闭）不抢回焦点', async () => {
    const pill = new FakeHTMLElement();
    setFocused(pill);
    delegations.openDetail('dlg_2');
    delegations.closeDetail();
    await flushTimer();
    expect(focused()).toBe(focusDoc.body);
  });
});

describe('inert / aria-hidden 隐藏层的接线', () => {
  it('ChatsArea / CardChat 保留 inert + aria-hidden 隔离（不靠删属性绕过）', () => {
    const area = readFileSync(
      resolve('apps/desktop/src/renderer/src/lib/features/chats/ChatsArea.svelte'),
      'utf8',
    );
    expect(area).toContain('inert={anyOverlayOpen}');
    expect(area).toContain("aria-hidden={anyOverlayOpen ? 'true' : undefined}");
    const card = readFileSync(
      resolve('apps/desktop/src/renderer/src/lib/features/board/CardChat.svelte'),
      'utf8',
    );
    expect(card).toContain('inert={overlayOpen}');
    expect(card).toContain("aria-hidden={overlayOpen ? 'true' : undefined}");
  });

  it('NarrowShell 在列表层隐藏前（$effect.pre，DOM 更新之前）移走列表内焦点', () => {
    const shell = readFileSync(
      resolve('apps/desktop/src/renderer/src/lib/features/shell/NarrowShell.svelte'),
      'utf8',
    );
    expect(shell).toContain('inert={showDetail}');
    expect(shell).toContain("aria-hidden={showDetail ? 'true' : undefined}");
    expect(shell).toContain('$effect.pre(');
    expect(shell).toContain('releaseFocusBeforeHide(listLayer)');
    expect(shell).toContain('bind:this={listLayer}');
  });
});
