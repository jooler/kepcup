import { flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PresentListReportsOutput, PresentReportListItem } from '@kepcup/shared';
import type { SourceId } from '$lib/rpc/connections.svelte';

/**
 * 右栏「产物 → 报告」控制器（BotReportsTabController）的行为：挂载拉第一页、失败重试、
 * 空态、加载更多（游标 + 去重）、点击打开 host 'panel' 的独立报告浮层，以及换会话 / 换 Bot
 * 时收起浮层 / 重拉 / 丢弃旧响应。组件 `BotReportsTab.svelte` 只按这些状态渲染。
 */

const mocks = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; payload: unknown }>,
  responses: [] as unknown[],
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    call: async (method: string, payload?: unknown) => {
      mocks.calls.push({ method, payload });
      const next = mocks.responses.shift();
      if (next === undefined) throw new Error(`unexpected ${method}`);
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? (next as () => unknown)() : next;
    },
  },
}));

vi.mock('$lib/rpc/connections.svelte', () => ({
  connections: { get: () => ({ call: async () => ({}) }) },
}));

vi.mock('svelte-sonner', () => ({ toast: mocks.toast }));

vi.mock('$lib/i18n', () => ({
  t: (key: string) => key,
  errorText: (_code: string | undefined, fallback: string) => fallback,
}));

const { BotReportsTabController, REPORTS_PAGE_SIZE } = await import('./bot-reports-tab.svelte');
const { reportViewer } = await import('$lib/features/present/report-viewer.svelte');

function reportItem(
  id: string,
  overrides: Partial<PresentReportListItem> = {},
): PresentReportListItem {
  return {
    messageId: id,
    messageSeq: 1,
    conversationId: `conv_${id}`,
    conversationTitle: `会话 ${id}`,
    createdAt: 1000,
    report: {
      title: `报告 ${id}`,
      summary: '摘要',
      sections: [{ heading: '一', body: '正文' }],
    },
    ...overrides,
  };
}

function page(
  reports: PresentReportListItem[],
  total: number,
  hasMore: boolean,
): PresentListReportsOutput {
  return { reports, total, hasMore };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function settle(): Promise<void> {
  flushSync();
  await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync();
}

const stops: Array<() => void> = [];

function mount(initial: {
  botId: string;
  conversationId?: string;
  source?: SourceId;
  exchange?: boolean;
  quote?: (item: PresentReportListItem) => boolean;
  omitQuote?: boolean;
}) {
  const props = $state({
    botId: initial.botId,
    conversationId: initial.conversationId,
    source: initial.source ?? 'local',
    exchange: initial.exchange ?? false,
  });
  const quoteCalls: PresentReportListItem[] = [];
  const tab = new BotReportsTabController({
    botId: () => props.botId,
    conversationId: () => props.conversationId,
    source: () => props.source,
    exchange: () => props.exchange,
    ...(initial.omitQuote === true
      ? {}
      : {
          quote: (item: PresentReportListItem) => {
            quoteCalls.push(item);
            return initial.quote === undefined ? true : initial.quote(item);
          },
        }),
  });
  const stop = $effect.root(() => {
    $effect(() => tab.sync());
    $effect(() => tab.syncOwner());
  });
  stops.push(stop);
  return { tab, props, quoteCalls };
}

beforeEach(() => {
  mocks.calls.length = 0;
  mocks.responses.length = 0;
  mocks.toast.success.mockClear();
  mocks.toast.error.mockClear();
  reportViewer.clear();
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  reportViewer.clear();
});

describe('BotReportsTabController', () => {
  it('挂载即按 Bot 拉第一页（每页 30 条，来自 shared 契约默认值）', async () => {
    mocks.responses.push(page([reportItem('m1'), reportItem('m2')], 2, false));
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    expect(REPORTS_PAGE_SIZE).toBe(30);
    expect(mocks.calls).toEqual([
      { method: 'present.listReports', payload: { botId: 'bot_1', limit: 30 } },
    ]);
    expect(tab.reports.map((entry) => entry.messageId)).toEqual(['m1', 'm2']);
    expect(tab.hasMore).toBe(false);
    expect(tab.loaded).toBe(true);
    expect(tab.loading).toBe(false);
    expect(tab.loadError).toBeNull();
  });

  it('加载失败进错误态（可重试回到列表），空列表进空态', async () => {
    mocks.responses.push(new Error('boom'), page([reportItem('m1')], 1, false));
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    expect(tab.loadError).toBe('reportsTab.loadFailed');
    expect(tab.loaded).toBe(true);
    expect(tab.loading).toBe(false);
    expect(tab.reports).toEqual([]);

    await tab.loadFirstPage();
    expect(tab.loadError).toBeNull();
    expect(tab.reports.map((entry) => entry.messageId)).toEqual(['m1']);
  });

  it('没有报告时停在空态（不报错）', async () => {
    mocks.responses.push(page([], 0, false));
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    expect(tab.reports).toEqual([]);
    expect(tab.loadError).toBeNull();
    expect(tab.loaded).toBe(true);
    expect(tab.hasMore).toBe(false);
  });

  it('点击条目打开 host panel / session null 的独立文档，标题空白回退占位文案', async () => {
    mocks.responses.push(
      page(
        [
          reportItem('m1', {
            report: {
              title: '   ',
              summary: '摘要',
              sections: [{ heading: '一', body: '正文' }],
              conclusion: '结论',
            },
          }),
        ],
        1,
        false,
      ),
    );
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    tab.openReport(tab.reports[0]!);
    const doc = reportViewer.current;
    expect(doc?.host).toBe('panel');
    expect(doc?.session).toBeNull();
    expect(doc?.conversationId).toBe('conv_m1');
    expect(doc?.messageId).toBe('m1');
    expect(doc?.report).toEqual({
      title: 'present.untitled',
      summary: '摘要',
      sections: [{ heading: '一', body: '正文' }],
      conclusion: '结论',
    });
  });

  it('「加载更多」用最后一条作游标并按 messageId 去重', async () => {
    const m1 = reportItem('m1', { createdAt: 1000 });
    const m2 = reportItem('m2', { createdAt: 900 });
    mocks.responses.push(page([m1, m2], 3, true));
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    expect(tab.hasMore).toBe(true);

    mocks.responses.push(
      page([reportItem('m2', { createdAt: 900 }), reportItem('m3', { createdAt: 800 })], 3, false),
    );
    await tab.loadMore();
    expect(mocks.calls[1]).toEqual({
      method: 'present.listReports',
      payload: { botId: 'bot_1', limit: 30, before: { createdAt: 900, messageId: 'm2' } },
    });
    expect(tab.reports.map((entry) => entry.messageId)).toEqual(['m1', 'm2', 'm3']);
    expect(tab.hasMore).toBe(false);
    expect(tab.loadingMore).toBe(false);

    // 没有更多时不再请求。
    await tab.loadMore();
    expect(mocks.calls).toHaveLength(2);
  });

  it('「加载更多」失败 toast 报错且保留已有列表', async () => {
    mocks.responses.push(page([reportItem('m1')], 2, true));
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    mocks.responses.push(new Error('boom'));
    await tab.loadMore();
    expect(mocks.toast.error).toHaveBeenCalledWith('reportsTab.loadFailed');
    expect(tab.reports.map((entry) => entry.messageId)).toEqual(['m1']);
    expect(tab.loadingMore).toBe(false);
    expect(tab.hasMore).toBe(true);
  });

  it('换会话收起右栏报告浮层，但不重拉同一 Bot 的列表', async () => {
    mocks.responses.push(page([reportItem('m1')], 1, false));
    const { tab, props } = mount({ botId: 'bot_1', conversationId: 'conv_a' });
    await settle();
    tab.openReport(tab.reports[0]!);
    expect(reportViewer.open).toBe(true);

    props.conversationId = 'conv_b';
    await settle();
    expect(reportViewer.current).toBeNull();
    expect(tab.reports.map((entry) => entry.messageId)).toEqual(['m1']);
    expect(mocks.calls).toHaveLength(1);
  });

  it('换 Bot 重新拉第一页并收起浮层', async () => {
    mocks.responses.push(page([reportItem('m1')], 1, false));
    const { tab, props } = mount({ botId: 'bot_1', conversationId: 'conv_a' });
    await settle();
    tab.openReport(tab.reports[0]!);

    mocks.responses.push(page([reportItem('m9')], 1, false));
    props.botId = 'bot_2';
    await settle();
    expect(reportViewer.current).toBeNull();
    expect(mocks.calls[1]).toEqual({
      method: 'present.listReports',
      payload: { botId: 'bot_2', limit: 30 },
    });
    expect(tab.reports.map((entry) => entry.messageId)).toEqual(['m9']);
  });

  it('丢弃上一个 Bot 的慢响应（latest-wins）', async () => {
    const slow = deferred<PresentListReportsOutput>();
    mocks.responses.push(() => slow.promise);
    const { tab, props } = mount({ botId: 'bot_1' });
    await settle();

    mocks.responses.push(page([reportItem('m2')], 1, false));
    props.botId = 'bot_2';
    await settle();
    slow.resolve(page([reportItem('m1')], 1, false));
    await settle();
    expect(tab.reports.map((entry) => entry.messageId)).toEqual(['m2']);
    expect(tab.loading).toBe(false);
  });

  it('closePanelReport 只收右栏独立浮层，不动会话内报告浮层', async () => {
    const { tab } = mount({ botId: 'bot_1' });
    await settle();
    reportViewer.show({
      messageId: 'chat_msg',
      messageSeq: 2,
      conversationId: 'conv_1',
      session: { conversationId: 'conv_1' },
      host: 'chats',
      report: { title: '会话内报告', summary: '', sections: [] },
    });
    tab.closePanelReport();
    expect(reportViewer.current?.messageId).toBe('chat_msg');
  });

  it('引用可用性：只能引用当前会话自己的报告；无会话禁用；交换会话不提供', async () => {
    mocks.responses.push(
      page(
        [
          reportItem('m1', { conversationId: 'conv_a' }),
          reportItem('m2', { conversationId: 'conv_b' }),
        ],
        2,
        false,
      ),
    );
    const { tab, props } = mount({ botId: 'bot_1', conversationId: 'conv_a' });
    await settle();
    expect(tab.quoteStateOf(tab.reports[0]!)).toBe('ready');
    expect(tab.quoteStateOf(tab.reports[1]!)).toBe('other-conversation');

    props.conversationId = undefined;
    await settle();
    expect(tab.quoteStateOf(tab.reports[0]!)).toBe('no-conversation');

    props.conversationId = 'conv_a';
    props.exchange = true;
    await settle();
    expect(tab.quoteStateOf(tab.reports[0]!)).toBe('hidden');
  });

  it('点击引用：把报告条目交给引用入口并收起右栏报告浮层', async () => {
    mocks.responses.push(page([reportItem('m1', { conversationId: 'conv_a' })], 1, false));
    const { tab, quoteCalls } = mount({ botId: 'bot_1', conversationId: 'conv_a' });
    await settle();
    tab.openReport(tab.reports[0]!);
    expect(reportViewer.current?.messageId).toBe('m1');

    expect(tab.quote(tab.reports[0]!)).toBe(true);
    expect(quoteCalls).toEqual([tab.reports[0]]);
    // 报告浮层收起，用户看得到输入框里的引用预览。
    expect(reportViewer.current).toBeNull();
  });

  it('不可引用时不调用引用入口、不动浮层，返回 false', async () => {
    mocks.responses.push(page([reportItem('m1', { conversationId: 'conv_b' })], 1, false));
    const { tab, quoteCalls } = mount({ botId: 'bot_1', conversationId: 'conv_a' });
    await settle();
    tab.openReport(tab.reports[0]!);

    expect(tab.quote(tab.reports[0]!)).toBe(false);
    expect(quoteCalls).toEqual([]);
    expect(reportViewer.current?.messageId).toBe('m1');
  });

  it('没有打开会话时不可引用：不调用引用入口、不动浮层，返回 false', async () => {
    mocks.responses.push(page([reportItem('m1', { conversationId: 'conv_a' })], 1, false));
    const { tab, quoteCalls } = mount({ botId: 'bot_1' });
    await settle();
    tab.openReport(tab.reports[0]!);

    expect(tab.quote(tab.reports[0]!)).toBe(false);
    expect(quoteCalls).toEqual([]);
    expect(reportViewer.current?.messageId).toBe('m1');
  });

  it('引用入口返回 false（会话在点击瞬间切走）时不收起浮层、返回 false', async () => {
    mocks.responses.push(page([reportItem('m1', { conversationId: 'conv_a' })], 1, false));
    const { tab } = mount({
      botId: 'bot_1',
      conversationId: 'conv_a',
      quote: () => false,
    });
    await settle();
    tab.openReport(tab.reports[0]!);

    expect(tab.quote(tab.reports[0]!)).toBe(false);
    // 浮层保留，用户仍能看到报告（不会出现「浮层收了、引用却没挂上」）。
    expect(reportViewer.current?.messageId).toBe('m1');
  });

  it('没有注入引用入口时 quote 返回 false、不动浮层', async () => {
    mocks.responses.push(page([reportItem('m1', { conversationId: 'conv_a' })], 1, false));
    const { tab } = mount({ botId: 'bot_1', conversationId: 'conv_a', omitQuote: true });
    await settle();
    tab.openReport(tab.reports[0]!);

    expect(tab.quote(tab.reports[0]!)).toBe(false);
    expect(reportViewer.current?.messageId).toBe('m1');
  });
});
