import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  EARLIER_AUTO_LOAD_THRESHOLD_PX,
  MAX_CONSECUTIVE_EMPTY_EARLIER_PAGES,
  anchoredScrollTop,
  beginEarlierSlotHold,
  compensatedScrollTop,
  createEarlierSlotHoldState,
  contentTopFromViewport,
  earlierViewKey,
  firstVisibleRowIndex,
  hasVisibleEarlierProgress,
  isAtBottomForEarlierAutoLoad,
  isEarlierPrepend,
  isEarlierSlotHeld,
  isShortEarlierScroll,
  nextEmptyEarlierPageStreak,
  runEarlierPage,
  settleEarlierSlotHold,
  shortListPinnedScrollTop,
  shouldAutoLoadEarlier,
  shouldContinueEarlierAutoLoad,
  shouldHoldEarlierSlot,
  shouldRenderEarlierSlot,
  trackEarlierLoad,
  type AnchorCapture,
  type AnchorMeasurement,
  type EarlierLoadTracker,
  type EarlierPageHost,
  type ScrollMetrics,
  type TranscriptSnapshot,
} from './earlier-autoload';

function input(patch: Partial<Parameters<typeof shouldAutoLoadEarlier>[0]> = {}) {
  return {
    scrollTop: 120,
    hasEarlier: true,
    loadingEarlier: false,
    failed: false,
    loadingThisView: false,
    atBottom: false,
    ...patch,
  };
}

function snapshot(patch: Partial<TranscriptSnapshot> = {}): TranscriptSnapshot {
  return { key: 'conv-1', headId: 'm10', tailId: 'm20', count: 11, ...patch };
}

describe('shouldAutoLoadEarlier', () => {
  it('只在距离顶部不超过阈值时触发', () => {
    expect(EARLIER_AUTO_LOAD_THRESHOLD_PX).toBe(200);
    expect(shouldAutoLoadEarlier(input({ scrollTop: 0 }))).toBe(true);
    expect(shouldAutoLoadEarlier(input({ scrollTop: 200 }))).toBe(true);
    expect(shouldAutoLoadEarlier(input({ scrollTop: 201 }))).toBe(false);
    expect(shouldAutoLoadEarlier(input({ scrollTop: 120, threshold: 100 }))).toBe(false);
    expect(shouldAutoLoadEarlier(input({ scrollTop: Number.NaN }))).toBe(false);
  });

  it('没有更早消息时停在顶部也不触发（hasEarlier=false）', () => {
    expect(shouldAutoLoadEarlier(input({ scrollTop: 0, hasEarlier: false }))).toBe(false);
  });

  it('同一视图在途 / store 正在加载 / 另一调用已在途时均去重', () => {
    expect(shouldAutoLoadEarlier(input({ loadingEarlier: true }))).toBe(false);
    expect(shouldAutoLoadEarlier(input({ loadingThisView: true }))).toBe(false);
  });

  it('失败后不再自动触发（避免无限重试循环），需显式重试', () => {
    expect(shouldAutoLoadEarlier(input({ scrollTop: 0, failed: true }))).toBe(false);
  });

  it('已贴底（可滚动且滚到底）时不触发，即使 scrollTop 仍在阈值内', () => {
    expect(shouldAutoLoadEarlier(input({ scrollTop: 100, atBottom: true }))).toBe(false);
  });

  it('阈值边界含小数与负滚动位置', () => {
    expect(shouldAutoLoadEarlier(input({ scrollTop: -4 }))).toBe(true);
    expect(shouldAutoLoadEarlier(input({ scrollTop: 199.5 }))).toBe(true);
    expect(shouldAutoLoadEarlier(input({ scrollTop: 200.5 }))).toBe(false);
  });
});

describe('isAtBottomForEarlierAutoLoad', () => {
  it('内容不足一屏停在顶部（scrollTop=0）不算贴底，仍需自动补页', () => {
    expect(
      isAtBottomForEarlierAutoLoad({ scrollTop: 0, scrollHeight: 300, clientHeight: 400 }),
    ).toBe(false);
  });

  it('可滚动且已经滚到底才算贴底（含短可滚动列表）', () => {
    expect(
      isAtBottomForEarlierAutoLoad({ scrollTop: 100, scrollHeight: 500, clientHeight: 400 }),
    ).toBe(true);
    expect(
      isAtBottomForEarlierAutoLoad({ scrollTop: 50, scrollHeight: 500, clientHeight: 400 }),
    ).toBe(false);
  });

  it('在长列表顶部 / 中部不算贴底', () => {
    expect(
      isAtBottomForEarlierAutoLoad({ scrollTop: 120, scrollHeight: 5000, clientHeight: 600 }),
    ).toBe(false);
  });

  it('非法数值安全返回 false', () => {
    expect(
      isAtBottomForEarlierAutoLoad({
        scrollTop: Number.NaN,
        scrollHeight: 500,
        clientHeight: 400,
      }),
    ).toBe(false);
  });
});

describe('firstVisibleRowIndex', () => {
  it('跳过完全在视口上方的行，取第一条与视口相交的行', () => {
    const rows = [
      { top: -80, bottom: -10 },
      { top: -5, bottom: 40 },
      { top: 44, bottom: 100 },
    ];
    expect(firstVisibleRowIndex(rows, 0)).toBe(1);
  });

  it('没有与视口相交的行时返回 null', () => {
    expect(firstVisibleRowIndex([{ top: -60, bottom: -1 }], 0)).toBeNull();
    expect(firstVisibleRowIndex([], 0)).toBeNull();
  });

  it('刚好贴着视口顶边（bottom === viewportTop）的行不算可见', () => {
    expect(
      firstVisibleRowIndex(
        [
          { top: -30, bottom: 0 },
          { top: 4, bottom: 30 },
        ],
        0,
      ),
    ).toBe(1);
  });
});

describe('锚点补偿（加载在途期间滚动）', () => {
  it('内容坐标 = 视口偏移 + scrollTop', () => {
    expect(contentTopFromViewport(100, 0)).toBe(100);
    expect(contentTopFromViewport(-20, 300)).toBe(280);
  });

  it('前插使锚点下移时补偿同样的 scrollTop（无在途滚动）', () => {
    expect(anchoredScrollTop(0, 1200)).toBe(1200);
    expect(anchoredScrollTop(150, 640)).toBe(790);
    expect(
      compensatedScrollTop(contentTopFromViewport(100, 50), {
        connected: true,
        contentTop: contentTopFromViewport(400, 50),
        scrollTop: 50,
      }),
    ).toBe(350);
  });

  it('加载在途期间用户向下滚动 u 后，补偿结果保留这 u（不回拉）', () => {
    // S0=0，锚点视口 top=100 → 内容坐标 100；
    // 在途期间用户滚了 120，前插内容高度 500：
    // 锚点视口 top = 100 - 120 + 500 = 480，当前 scrollTop = 120。
    const anchorContentTop = contentTopFromViewport(100, 0);
    const measurement: AnchorMeasurement = {
      connected: true,
      contentTop: contentTopFromViewport(480, 120),
      scrollTop: 120,
    };
    expect(compensatedScrollTop(anchorContentTop, measurement)).toBe(620);
  });

  it('在途期间滚动到顶时，补偿仍按当前滚动量计算（S0 + u + H）', () => {
    // S0=400、锚点视口 top=100 → 内容坐标 500；在途期间用户向上滚 400 到顶，
    // 前插 600 → 锚点视口 top=1100、scrollTop=0；结果应为 400-400+600=600。
    const anchorContentTop = contentTopFromViewport(100, 400);
    const measurement: AnchorMeasurement = {
      connected: true,
      contentTop: contentTopFromViewport(1100, 0),
      scrollTop: 0,
    };
    expect(compensatedScrollTop(anchorContentTop, measurement)).toBe(600);
  });

  it('负向位移夹到 0，非法数值安全兜底', () => {
    expect(anchoredScrollTop(20, -100)).toBe(0);
    expect(anchoredScrollTop(Number.NaN, 10)).toBe(0);
    expect(anchoredScrollTop(50, Number.NaN)).toBe(50);
    expect(
      compensatedScrollTop(Number.NaN, { connected: true, contentTop: 10, scrollTop: 50 }),
    ).toBe(50);
  });
});

describe('isEarlierPrepend', () => {
  it('正常前插：头部变化、尾部不变', () => {
    expect(isEarlierPrepend(snapshot(), snapshot({ headId: 'm5', count: 16 }))).toBe(true);
  });

  it('尾部新消息：尾部变化、头部不变，不算前插', () => {
    expect(isEarlierPrepend(snapshot(), snapshot({ tailId: 'm21', count: 12 }))).toBe(false);
  });

  it('之前没有可见消息时，前插出第一条可见消息靠加载在途标记识别', () => {
    const empty = snapshot({ headId: null, tailId: null, count: 0 });
    const first = snapshot({ headId: 'm1', tailId: 'm1', count: 1 });
    expect(isEarlierPrepend(empty, first, { earlierLoadInFlight: true })).toBe(true);
    expect(isEarlierPrepend(empty, first)).toBe(false);
  });

  it('切到别的对话 / 条数未增长时不算前插', () => {
    expect(isEarlierPrepend(snapshot(), snapshot({ key: 'conv-2', headId: 'm5', count: 16 }))).toBe(
      false,
    );
    expect(isEarlierPrepend(snapshot(), snapshot())).toBe(false);
  });
});

describe('hasVisibleEarlierProgress', () => {
  it('过滤后可见消息没有增加时视为无可见新增（隐藏页）', () => {
    expect(hasVisibleEarlierProgress(snapshot(), snapshot())).toBe(false);
    expect(hasVisibleEarlierProgress(snapshot(), snapshot({ count: 10 }))).toBe(false);
  });

  it('头部新增可见消息算有进展', () => {
    expect(hasVisibleEarlierProgress(snapshot(), snapshot({ headId: 'm5', count: 16 }))).toBe(true);
  });

  it('之前零可见消息、现在出现可见消息算有进展', () => {
    expect(
      hasVisibleEarlierProgress(
        snapshot({ headId: null, tailId: null, count: 0 }),
        snapshot({ headId: 'm1', tailId: 'm1', count: 1 }),
      ),
    ).toBe(true);
  });

  it('只在尾部追加 / 切走对话不算更早消息进展', () => {
    expect(hasVisibleEarlierProgress(snapshot(), snapshot({ tailId: 'm21', count: 12 }))).toBe(
      false,
    );
    expect(
      hasVisibleEarlierProgress(snapshot(), snapshot({ key: 'conv-2', headId: 'm5', count: 16 })),
    ).toBe(false);
  });
});

describe('续拉判定与隐藏页上限', () => {
  const appliedProgress = { status: 'applied' as const, visibleProgress: true };
  const appliedEmpty = { status: 'applied' as const, visibleProgress: false };

  it('短列表：有可见新增且仍在顶部时继续加载', () => {
    expect(shouldContinueEarlierAutoLoad(appliedProgress, input({ scrollTop: 0 }))).toBe(true);
  });

  it('可见新增后距顶部超过阈值 / 已贴底 / hasEarlier 变假时停止', () => {
    expect(shouldContinueEarlierAutoLoad(appliedProgress, input({ scrollTop: 201 }))).toBe(false);
    expect(
      shouldContinueEarlierAutoLoad(appliedProgress, input({ scrollTop: 0, atBottom: true })),
    ).toBe(false);
    expect(
      shouldContinueEarlierAutoLoad(appliedProgress, input({ scrollTop: 0, hasEarlier: false })),
    ).toBe(false);
  });

  it('失败 / 过期 / 锚点失效不续拉', () => {
    expect(
      shouldContinueEarlierAutoLoad({ status: 'failed', visibleProgress: false }, input()),
    ).toBe(false);
    expect(
      shouldContinueEarlierAutoLoad({ status: 'stale', visibleProgress: false }, input()),
    ).toBe(false);
    expect(
      shouldContinueEarlierAutoLoad({ status: 'anchor-lost', visibleProgress: true }, input()),
    ).toBe(false);
  });

  it('隐藏页：未达连续上限时可续拉寻找可见内容，达到上限后停止', () => {
    expect(MAX_CONSECUTIVE_EMPTY_EARLIER_PAGES).toBe(5);
    expect(shouldContinueEarlierAutoLoad(appliedEmpty, input({ scrollTop: 0 }), 1)).toBe(true);
    expect(
      shouldContinueEarlierAutoLoad(
        appliedEmpty,
        input({ scrollTop: 0 }),
        MAX_CONSECUTIVE_EMPTY_EARLIER_PAGES - 1,
      ),
    ).toBe(true);
    expect(
      shouldContinueEarlierAutoLoad(
        appliedEmpty,
        input({ scrollTop: 0 }),
        MAX_CONSECUTIVE_EMPTY_EARLIER_PAGES,
      ),
    ).toBe(false);
  });
});

describe('nextEmptyEarlierPageStreak', () => {
  it('有可见新增 / 失败时清零，隐藏页递增', () => {
    expect(nextEmptyEarlierPageStreak(3, { status: 'applied', visibleProgress: true })).toBe(0);
    expect(nextEmptyEarlierPageStreak(3, { status: 'failed', visibleProgress: false })).toBe(0);
    expect(nextEmptyEarlierPageStreak(3, { status: 'applied', visibleProgress: false })).toBe(4);
  });
});

describe('shouldRenderEarlierSlot', () => {
  it('无视图不渲染；有更早消息 / 加载中 / 失败时渲染', () => {
    expect(
      shouldRenderEarlierSlot({
        hasView: false,
        hasEarlier: true,
        loadingEarlier: true,
        failed: true,
        held: true,
      }),
    ).toBe(false);
    expect(
      shouldRenderEarlierSlot({
        hasView: true,
        hasEarlier: true,
        loadingEarlier: false,
        failed: false,
        held: false,
      }),
    ).toBe(true);
    expect(
      shouldRenderEarlierSlot({
        hasView: true,
        hasEarlier: false,
        loadingEarlier: true,
        failed: false,
        held: false,
      }),
    ).toBe(true);
    expect(
      shouldRenderEarlierSlot({
        hasView: true,
        hasEarlier: false,
        loadingEarlier: false,
        failed: true,
        held: false,
      }),
    ).toBe(true);
  });

  it('开始加载过的视图即使 hasEarlier 变假也保留槽位（末页隐藏不产生 36px 位移）', () => {
    expect(
      shouldRenderEarlierSlot({
        hasView: true,
        hasEarlier: false,
        loadingEarlier: false,
        failed: false,
        held: true,
      }),
    ).toBe(true);
    expect(
      shouldRenderEarlierSlot({
        hasView: true,
        hasEarlier: false,
        loadingEarlier: false,
        failed: false,
        held: false,
      }),
    ).toBe(false);
  });
});

interface FakeHostOptions {
  before?: TranscriptSnapshot;
  after?: TranscriptSnapshot;
  anchor?: AnchorCapture | null;
  initialGeneration?: number;
  generationAfterLoad?: number;
  sameViewAfterLoad?: boolean;
  failLoad?: boolean;
  measured?: AnchorMeasurement | null;
}

function createFakeHost(
  options: FakeHostOptions & {
    metricsBefore?: ScrollMetrics;
    metricsAfter?: ScrollMetrics;
  } = {},
) {
  const before = options.before ?? snapshot();
  const after = options.after ?? snapshot({ headId: 'm5', count: 16 });
  let loaded = false;
  let generation = options.initialGeneration ?? 0;
  let sameView = true;
  let scrollTop = 0;
  let measured: AnchorMeasurement | null = options.measured ?? {
    connected: true,
    contentTop: contentTopFromViewport(400, 0),
    scrollTop: 0,
  };
  const events: string[] = [];
  const scrolledTo: number[] = [];
  const host: EarlierPageHost = {
    isSameView: () => {
      events.push('isSameView');
      return sameView;
    },
    windowGeneration: () => generation,
    visibleSnapshot: () => (loaded ? after : before),
    captureAnchor: () => {
      events.push('capture');
      if (options.anchor === null) return null;
      return (
        options.anchor ?? { node: { name: 'anchor' }, contentTop: contentTopFromViewport(100, 0) }
      );
    },
    measureAnchor: () => {
      events.push('measure');
      return measured;
    },
    loadEarlier: async () => {
      events.push('load');
      if (options.failLoad) {
        generation += 1;
        throw new Error('network');
      }
      loaded = true;
      generation = options.generationAfterLoad ?? generation + 1;
      sameView = options.sameViewAfterLoad ?? sameView;
      if (options.measured === undefined) {
        measured = {
          connected: true,
          contentTop: contentTopFromViewport(400, scrollTop),
          scrollTop,
        };
      }
    },
    afterDomUpdate: async () => {
      events.push('dom');
    },
    scrollTo: (value) => {
      events.push('scroll');
      scrollTop = value;
      scrolledTo.push(value);
    },
    ...((options.metricsBefore !== undefined || options.metricsAfter !== undefined) && {
      scrollMetrics: () =>
        loaded ? (options.metricsAfter ?? options.metricsBefore) : options.metricsBefore,
    }),
  };
  return {
    host,
    events,
    scrolledTo,
  };
}

describe('runEarlierPage', () => {
  it('正常加载：捕获 → 拉取 → 等 DOM → 校验代际 → 测量补偿', async () => {
    const { host, events, scrolledTo } = createFakeHost();
    const outcome = await runEarlierPage(host, 0);
    expect(outcome).toEqual({ status: 'applied', visibleProgress: true, compensated: true });
    expect(scrolledTo).toEqual([300]);
    expect(events.slice(0, 5)).toEqual(['capture', 'load', 'dom', 'isSameView', 'measure']);
  });

  it('加载在途期间用户滚动：补偿后保持在滚动后的位置，不拉回起点', async () => {
    // 加载在途期间用户向下滚 120px，同时前插内容 500px：
    // 锚点视口 top = 100 - 120 + 500 = 480，当前 scrollTop = 120；
    // 内容坐标差 = (480+120)-100 = 500，结果 120+500=620。
    const { host, scrolledTo } = createFakeHost({
      measured: {
        connected: true,
        contentTop: contentTopFromViewport(480, 120),
        scrollTop: 120,
      },
    });
    const outcome = await runEarlierPage(host, 0);
    expect(outcome).toEqual({ status: 'applied', visibleProgress: true, compensated: true });
    expect(scrolledTo).toEqual([620]);
  });

  it('加载失败：返回 failed、不补偿、不续拉', async () => {
    const { host, scrolledTo, events } = createFakeHost({ failLoad: true });
    const result = await runEarlierPage(host, 0);
    expect(result.status).toBe('failed');
    expect(result.compensated).toBe(false);
    expect(scrolledTo).toEqual([]);
    expect(events).not.toContain('measure');
    expect(shouldContinueEarlierAutoLoad(result, input({ scrollTop: 0 }))).toBe(false);
  });

  it('失败后显式重试成功：第二轮正常补偿', async () => {
    const before = snapshot();
    const after = snapshot({ headId: 'm5', count: 16 });
    let generation = 0;
    let attempt = 0;
    let loaded = false;
    let scrollTop = 0;
    const scrolledTo: number[] = [];
    const host: EarlierPageHost = {
      isSameView: () => true,
      windowGeneration: () => generation,
      visibleSnapshot: () => (loaded ? after : before),
      captureAnchor: () => ({ node: 'anchor', contentTop: contentTopFromViewport(100, 0) }),
      measureAnchor: () => ({
        connected: true,
        contentTop: contentTopFromViewport(400, scrollTop),
        scrollTop,
      }),
      loadEarlier: async () => {
        attempt += 1;
        generation += 1;
        if (attempt === 1) throw new Error('network');
        loaded = true;
      },
      afterDomUpdate: async () => {},
      scrollTo: (value) => {
        scrollTop = value;
        scrolledTo.push(value);
      },
    };
    const first = await runEarlierPage(host, 0);
    expect(first.status).toBe('failed');
    expect(scrolledTo).toEqual([]);
    const second = await runEarlierPage(host, generation);
    expect(second).toEqual({ status: 'applied', visibleProgress: true, compensated: true });
    expect(scrolledTo).toEqual([300]);
  });

  it('窗口代际被其它窗口操作接管（+2）时返回 stale，不补偿、不续拉', async () => {
    const { host, events, scrolledTo } = createFakeHost({ generationAfterLoad: 2 });
    const outcome = await runEarlierPage(host, 0);
    expect(outcome).toEqual({ status: 'stale', visibleProgress: false, compensated: false });
    expect(scrolledTo).toEqual([]);
    expect(events).not.toContain('measure');
  });

  it('加载期间切走视图时返回 stale，不补偿、不续拉', async () => {
    const { host, scrolledTo } = createFakeHost({ sameViewAfterLoad: false });
    const outcome = await runEarlierPage(host, 0);
    expect(outcome.status).toBe('stale');
    expect(scrolledTo).toEqual([]);
  });

  it('锚点节点被移除时返回 anchor-lost，不补偿、不续拉', async () => {
    const { host, scrolledTo } = createFakeHost({
      measured: { connected: false, contentTop: 0, scrollTop: 0 },
    });
    const outcome = await runEarlierPage(host, 0);
    expect(outcome).toEqual({ status: 'anchor-lost', visibleProgress: true, compensated: false });
    expect(scrolledTo).toEqual([]);
  });

  it('之前没有可见行（锚点为 null）时仍应用结果，但不补偿', async () => {
    const { host, scrolledTo } = createFakeHost({
      before: snapshot({ headId: null, tailId: null, count: 0 }),
      after: snapshot({ headId: 'm1', tailId: 'm1', count: 1 }),
      anchor: null,
    });
    const outcome = await runEarlierPage(host, 0);
    expect(outcome).toEqual({ status: 'applied', visibleProgress: true, compensated: false });
    expect(scrolledTo).toEqual([]);
  });

  it('整页被过滤（隐藏页）：返回 applied 但 visibleProgress=false，锚点位移 0 不滚动', async () => {
    const { host, scrolledTo } = createFakeHost({
      after: snapshot(),
      measured: { connected: true, contentTop: contentTopFromViewport(100, 0), scrollTop: 0 },
    });
    const outcome = await runEarlierPage(host, 0);
    expect(outcome).toEqual({ status: 'applied', visibleProgress: false, compensated: false });
    expect(scrolledTo).toEqual([]);
  });
});

describe('短列表前插：跳过锚点补偿、保持贴底续拉', () => {
  it('识别不足一屏（不可滚动且 scrollTop=0）的滚动容器', () => {
    expect(isShortEarlierScroll({ scrollTop: 0, scrollHeight: 300, clientHeight: 400 })).toBe(true);
    expect(isShortEarlierScroll({ scrollTop: 0, scrollHeight: 400, clientHeight: 400 })).toBe(true);
    expect(isShortEarlierScroll({ scrollTop: 10, scrollHeight: 300, clientHeight: 400 })).toBe(
      false,
    );
    expect(isShortEarlierScroll({ scrollTop: 0, scrollHeight: 600, clientHeight: 400 })).toBe(
      false,
    );
    expect(isShortEarlierScroll(null)).toBe(false);
    expect(isShortEarlierScroll(undefined)).toBe(false);
    expect(
      isShortEarlierScroll({ scrollTop: Number.NaN, scrollHeight: 300, clientHeight: 400 }),
    ).toBe(false);
  });

  it('前插后的贴底位置：仍不足一屏返回 null，可滚动则返回 maxScroll', () => {
    expect(
      shortListPinnedScrollTop({ scrollTop: 0, scrollHeight: 350, clientHeight: 400 }),
    ).toBeNull();
    expect(
      shortListPinnedScrollTop({ scrollTop: 0, scrollHeight: 400, clientHeight: 400 }),
    ).toBeNull();
    expect(shortListPinnedScrollTop({ scrollTop: 0, scrollHeight: 500, clientHeight: 400 })).toBe(
      100,
    );
    expect(shortListPinnedScrollTop(null)).toBeNull();
  });

  it('仍不足一屏时跳过补偿、不滚动（scrollTop 保持 0，可继续续拉）', async () => {
    const { host, scrolledTo } = createFakeHost({
      metricsBefore: { scrollTop: 0, scrollHeight: 200, clientHeight: 400 },
      metricsAfter: { scrollTop: 0, scrollHeight: 350, clientHeight: 400 },
    });
    const outcome = await runEarlierPage(host, 0);
    expect(outcome).toEqual({ status: 'applied', visibleProgress: true, compensated: false });
    expect(scrolledTo).toEqual([]);
  });

  it('前插后刚好可滚动：不按 H 补偿，直接滚到底部（clamp 到 maxScroll）', async () => {
    const { host, scrolledTo } = createFakeHost({
      metricsBefore: { scrollTop: 0, scrollHeight: 350, clientHeight: 400 },
      metricsAfter: { scrollTop: 0, scrollHeight: 500, clientHeight: 400 },
    });
    const outcome = await runEarlierPage(host, 0);
    expect(outcome).toEqual({ status: 'applied', visibleProgress: true, compensated: false });
    expect(scrolledTo).toEqual([100]);
  });

  it('长列表（前插前可滚动）仍走锚点补偿', async () => {
    const { host, scrolledTo } = createFakeHost({
      metricsBefore: { scrollTop: 0, scrollHeight: 5000, clientHeight: 600 },
      metricsAfter: { scrollTop: 0, scrollHeight: 6200, clientHeight: 600 },
    });
    const outcome = await runEarlierPage(host, 0);
    expect(outcome).toEqual({ status: 'applied', visibleProgress: true, compensated: true });
    expect(scrolledTo).toEqual([300]);
  });
});

/** 模拟 MessageList 的续拉循环：真实 ScrollMetrics + clamp 的滚动容器。 */
function drainShortListAutoLoad(config: {
  clientHeight: number;
  initialScrollHeight: number;
  pageHeights: number[];
}) {
  let scrollHeight = config.initialScrollHeight;
  let scrollTop = 0;
  let hasEarlier = true;
  let remaining = config.pageHeights.length;
  let pageIndex = 0;
  let generation = 0;
  let count = 1;
  let head = 'm1';
  const scrolledTo: number[] = [];
  const tracker: EarlierLoadTracker = { key: null };
  const host: EarlierPageHost = {
    isSameView: () => true,
    windowGeneration: () => generation,
    visibleSnapshot: () => ({ key: 'conv-1', headId: head, tailId: 'm9', count }),
    captureAnchor: () => ({ node: 'anchor', contentTop: 0 }),
    measureAnchor: () => null,
    loadEarlier: async () => {
      const height = config.pageHeights[pageIndex] ?? 0;
      pageIndex += 1;
      remaining -= 1;
      scrollHeight += height;
      count += 1;
      head = `m${count}`;
      generation += 1;
      hasEarlier = remaining > 0;
    },
    afterDomUpdate: async () => {},
    scrollTo: (value) => {
      const max = Math.max(0, scrollHeight - config.clientHeight);
      scrollTop = Math.min(Math.max(0, value), max);
      scrolledTo.push(scrollTop);
    },
    scrollMetrics: () => ({ scrollTop, scrollHeight, clientHeight: config.clientHeight }),
  };
  const input = () => ({
    scrollTop,
    hasEarlier,
    loadingEarlier: false,
    failed: false,
    loadingThisView: tracker.key === 'conv-1',
    atBottom: isAtBottomForEarlierAutoLoad({
      scrollTop,
      scrollHeight,
      clientHeight: config.clientHeight,
    }),
  });
  let pages = 0;
  const run = async () => {
    while (shouldAutoLoadEarlier(input())) {
      const generationBefore = generation;
      const outcome = await trackEarlierLoad(tracker, 'conv-1', () =>
        runEarlierPage(host, generationBefore),
      );
      pages += 1;
      if (!shouldContinueEarlierAutoLoad(outcome, input(), 0)) break;
      if (pages > 50) throw new Error('自动加载未收敛');
    }
    return { pages, scrollTop, scrollHeight, scrolledTo, tracker };
  };
  return run();
}

describe('短列表续拉直到填满或 hasEarlier=false', () => {
  it('老内容不足一屏：继续补页，填满后滚到底部停止', async () => {
    const result = await drainShortListAutoLoad({
      clientHeight: 400,
      initialScrollHeight: 200,
      pageHeights: [120, 120, 120, 120],
    });
    // 第 1 页仍不足一屏（320）→ 不滚动继续；第 2 页填满（440）→ 滚到底部 40 后停止。
    expect(result.pages).toBe(2);
    expect(result.scrollHeight).toBe(440);
    expect(result.scrollTop).toBe(40);
    expect(result.scrolledTo).toEqual([40]);
    expect(result.tracker.key).toBeNull();
  });

  it('hasEarlier 先变假：停在中途，不虚报滚动', async () => {
    const result = await drainShortListAutoLoad({
      clientHeight: 400,
      initialScrollHeight: 200,
      pageHeights: [120],
    });
    expect(result.pages).toBe(1);
    expect(result.scrollHeight).toBe(320);
    expect(result.scrollTop).toBe(0);
    expect(result.scrolledTo).toEqual([]);
  });

  it('一直填不满：用完所有页（hasEarlier=false）才停，scrollTop 保持 0', async () => {
    const result = await drainShortListAutoLoad({
      clientHeight: 400,
      initialScrollHeight: 200,
      pageHeights: [50, 50, 50],
    });
    expect(result.pages).toBe(3);
    expect(result.scrollHeight).toBe(350);
    expect(result.scrollTop).toBe(0);
    expect(result.scrolledTo).toEqual([]);
  });
});

describe('顶部槽位保留：仅 applied 置位、按稳定会话键跨视图保持', () => {
  it('只有 applied 才置位（stale / failed / anchor-lost 不留空槽位）', () => {
    expect(shouldHoldEarlierSlot({ status: 'applied' })).toBe(true);
    expect(shouldHoldEarlierSlot({ status: 'failed' })).toBe(false);
    expect(shouldHoldEarlierSlot({ status: 'stale' })).toBe(false);
    expect(shouldHoldEarlierSlot({ status: 'anchor-lost' })).toBe(false);
  });

  it('按会话键记录：切到别的会话不误留，切回 / 视图重建后仍保持', () => {
    const held = new Set<string>();
    const conv1 = earlierViewKey('local', 'conv-1');
    const conv2 = earlierViewKey('local', 'conv-2');
    if (shouldHoldEarlierSlot({ status: 'applied' })) held.add(conv1);
    expect(isEarlierSlotHeld(held, conv1)).toBe(true);
    expect(isEarlierSlotHeld(held, conv2)).toBe(false);
    expect(isEarlierSlotHeld(held, earlierViewKey('team', 'conv-1'))).toBe(false);
    expect(isEarlierSlotHeld(held, '')).toBe(false);
    // 切回同一会话（视图对象重建后键不变）仍保留槽位
    expect(isEarlierSlotHeld(held, earlierViewKey('local', 'conv-1'))).toBe(true);
    // stale 加载不置位
    if (shouldHoldEarlierSlot({ status: 'stale' })) held.add(conv2);
    expect(isEarlierSlotHeld(held, conv2)).toBe(false);
  });
});

describe('顶部槽位在加载发起与 flush 期间保持：首次加载即末页不产生 36px 跳动', () => {
  const key = earlierViewKey('local', 'conv-1');

  it('发起加载即保留槽位；flush（hasEarlier / loadingEarlier 同批变假）期间仍为 true', () => {
    const held = new Set<string>();
    const hold = createEarlierSlotHoldState(held);
    let view = { hasEarlier: true, loadingEarlier: false, failed: false };
    const slotVisible = () =>
      shouldRenderEarlierSlot({
        hasView: true,
        hasEarlier: view.hasEarlier,
        loadingEarlier: view.loadingEarlier,
        failed: view.failed,
        held: isEarlierSlotHeld(held, key),
      });
    expect(slotVisible()).toBe(true);
    beginEarlierSlotHold(hold, key);
    view = { hasEarlier: true, loadingEarlier: true, failed: false };
    expect(slotVisible()).toBe(true);
    // loadEarlier 返回末页：hasEarlier / loadingEarlier 同一批次变假并触发 flush，
    // 此时结算（settle）还没执行，槽位也不能卸载。旧实现（等到 applied 才置位）
    // 在这一刻 held 仍为 false，槽位会被卸载——断言因此不是恒真。
    view = { hasEarlier: false, loadingEarlier: false, failed: false };
    expect(slotVisible()).toBe(true);
    expect(isEarlierSlotHeld(new Set<string>(), key)).toBe(false);
    settleEarlierSlotHold(hold, key, { status: 'applied' });
    expect(slotVisible()).toBe(true);
  });

  it('首次加载即末页：flush 期间槽位不卸载，锚点补偿按含槽位的完整高度计算', async () => {
    const SLOT = 36;
    const held = new Set<string>();
    const hold = createEarlierSlotHoldState(held);
    let hasEarlier = true;
    let loadingEarlier = false;
    let loadedPage = false;
    let generation = 0;
    let scrollTop = 0;
    let slotRendered = true;
    const scrolledTo: number[] = [];
    const anchorContentTop = contentTopFromViewport(100, 0);
    const flush = () => {
      slotRendered = shouldRenderEarlierSlot({
        hasView: true,
        hasEarlier,
        loadingEarlier,
        failed: false,
        held: isEarlierSlotHeld(held, key),
      });
    };
    const host: EarlierPageHost = {
      isSameView: () => true,
      windowGeneration: () => generation,
      visibleSnapshot: () =>
        loadedPage
          ? { key, headId: 'm1', tailId: 'm9', count: 11 }
          : { key, headId: 'm6', tailId: 'm9', count: 4 },
      captureAnchor: () => ({ node: 'anchor', contentTop: anchorContentTop }),
      measureAnchor: () => ({
        connected: true,
        // 槽位是否渲染直接体现在锚点内容坐标上（卸载则内容上偏 36px）
        contentTop: anchorContentTop + 400 - (slotRendered ? 0 : SLOT),
        scrollTop,
      }),
      loadEarlier: async () => {
        loadingEarlier = true;
        // 返回末页：同一微任务里 hasEarlier / loadingEarlier 变假并触发 flush
        loadedPage = true;
        hasEarlier = false;
        loadingEarlier = false;
        generation += 1;
        flush();
      },
      afterDomUpdate: async () => {
        flush();
      },
      scrollTo: (value) => {
        scrollTop = value;
        scrolledTo.push(value);
      },
    };
    // 模拟 MessageList：发起加载前先保留槽位
    beginEarlierSlotHold(hold, key);
    const outcome = await runEarlierPage(host, 0);
    settleEarlierSlotHold(hold, key, outcome);
    expect(outcome).toEqual({ status: 'applied', visibleProgress: true, compensated: true });
    // flush 期间槽位一直在，锚点位移就是整 400px（少补 36px 的旧回归不再出现）
    expect(slotRendered).toBe(true);
    expect(scrolledTo).toEqual([400]);
    // 旧回归下（flush 中槽位卸载 36px）会算出 364，与 400 不同
    expect(
      compensatedScrollTop(anchorContentTop, {
        connected: true,
        contentTop: anchorContentTop + 400 - SLOT,
        scrollTop: 0,
      }),
    ).toBe(364);
  });

  it('首次加载即末页的短列表：flush 期间槽位高度计入 scrollHeight，滚底位置正确', async () => {
    const SLOT = 36;
    const held = new Set<string>();
    const hold = createEarlierSlotHoldState(held);
    let hasEarlier = true;
    let loadingEarlier = false;
    let loadedPage = false;
    let generation = 0;
    let scrollTop = 0;
    let slotRendered = true;
    const scrolledTo: number[] = [];
    // 消息内容 204px + 36px 槽位 = 240px（不足一屏 clientHeight=400）
    let contentHeight = 204;
    const scrollHeightNow = () => contentHeight + (slotRendered ? SLOT : 0);
    const flush = () => {
      slotRendered = shouldRenderEarlierSlot({
        hasView: true,
        hasEarlier,
        loadingEarlier,
        failed: false,
        held: isEarlierSlotHeld(held, key),
      });
    };
    const host: EarlierPageHost = {
      isSameView: () => true,
      windowGeneration: () => generation,
      visibleSnapshot: () =>
        loadedPage
          ? { key, headId: 'm1', tailId: 'm9', count: 11 }
          : { key, headId: 'm6', tailId: 'm9', count: 4 },
      captureAnchor: () => ({ node: 'anchor', contentTop: 10 }),
      measureAnchor: () => null,
      loadEarlier: async () => {
        loadingEarlier = true;
        loadedPage = true;
        hasEarlier = false;
        loadingEarlier = false;
        contentHeight = 424; // 前插一页后刚好可滚动（含槽位 460）
        generation += 1;
        flush();
      },
      afterDomUpdate: async () => {
        flush();
      },
      scrollTo: (value) => {
        scrollTop = Math.min(Math.max(0, value), Math.max(0, scrollHeightNow() - 400));
        scrolledTo.push(scrollTop);
      },
      scrollMetrics: () => ({
        scrollTop,
        scrollHeight: scrollHeightNow(),
        clientHeight: 400,
      }),
    };
    beginEarlierSlotHold(hold, key);
    const outcome = await runEarlierPage(host, 0);
    settleEarlierSlotHold(hold, key, outcome);
    expect(outcome.status).toBe('applied');
    expect(slotRendered).toBe(true);
    // 460 - 400 = 60；若 flush 中槽位卸载，scrollHeight 少 36 会少滚 36px
    expect(scrolledTo).toEqual([60]);
  });

  it('非 applied（stale / failed / anchor-lost）且此前未保留时撤销槽位；applied 保留', () => {
    for (const status of ['stale', 'failed', 'anchor-lost'] as const) {
      const held = new Set<string>();
      const hold = createEarlierSlotHoldState(held);
      beginEarlierSlotHold(hold, key);
      expect(isEarlierSlotHeld(held, key)).toBe(true);
      settleEarlierSlotHold(hold, key, { status });
      expect(isEarlierSlotHeld(held, key)).toBe(false);
      expect(hold.inflight.has(key)).toBe(false);
    }
    const appliedHeld = new Set<string>();
    const appliedHold = createEarlierSlotHoldState(appliedHeld);
    beginEarlierSlotHold(appliedHold, key);
    settleEarlierSlotHold(appliedHold, key, { status: 'applied' });
    expect(isEarlierSlotHeld(appliedHeld, key)).toBe(true);
    expect(appliedHold.applied.has(key)).toBe(true);
  });

  it('并发交错：同会话两个在飞加载，其中一个 stale 不误删另一个仍在使用的槽位', () => {
    const held = new Set<string>();
    const hold = createEarlierSlotHoldState(held);
    beginEarlierSlotHold(hold, key);
    beginEarlierSlotHold(hold, key);
    expect(hold.inflight.get(key)).toBe(2);
    // 第一个结算为 stale：仍有第二个在飞，槽位必须保持
    settleEarlierSlotHold(hold, key, { status: 'stale' });
    expect(isEarlierSlotHeld(held, key)).toBe(true);
    expect(hold.inflight.get(key)).toBe(1);
    // 第二个结算为 anchor-lost：已无在飞且未 applied 过，才撤销
    settleEarlierSlotHold(hold, key, { status: 'anchor-lost' });
    expect(isEarlierSlotHeld(held, key)).toBe(false);
    expect(hold.inflight.has(key)).toBe(false);
  });

  it('此前已 applied 保留的键，后续失败 / stale / anchor-lost 不误删', () => {
    const held = new Set<string>();
    const hold = createEarlierSlotHoldState(held);
    beginEarlierSlotHold(hold, key);
    settleEarlierSlotHold(hold, key, { status: 'applied' });
    expect(held.has(key)).toBe(true);
    for (const status of ['stale', 'failed', 'anchor-lost'] as const) {
      beginEarlierSlotHold(hold, key);
      settleEarlierSlotHold(hold, key, { status });
      expect(held.has(key)).toBe(true);
    }
  });

  it('空会话键不保留也不删除任何键', () => {
    const held = new Set<string>(['k']);
    const hold = createEarlierSlotHoldState(held);
    beginEarlierSlotHold(hold, '');
    expect(held.has('')).toBe(false);
    expect(hold.inflight.size).toBe(0);
    settleEarlierSlotHold(hold, '', { status: 'stale' });
    expect([...held]).toEqual(['k']);
  });
});

describe('trackEarlierLoad：在途标记在 tick（afterDomUpdate）期间保持', () => {
  it('afterDomUpdate 期间的 transcript $effect 仍能识别 count=0 前插，结算后清除', async () => {
    const tracker: EarlierLoadTracker = { key: null };
    const empty = snapshot({ key: 'conv-1', headId: null, tailId: null, count: 0 });
    const first = snapshot({ key: 'conv-1', headId: 'm1', tailId: 'm1', count: 1 });
    const seenInFlight: (string | null)[] = [];
    const prependDetected: boolean[] = [];
    const { host } = createFakeHost({
      before: empty,
      after: first,
      anchor: null,
    });
    const afterDomUpdate = host.afterDomUpdate;
    host.afterDomUpdate = async () => {
      // 此时 Svelte 的 transcript $effect 会在 tick 中运行
      seenInFlight.push(tracker.key);
      prependDetected.push(
        isEarlierPrepend(empty, first, { earlierLoadInFlight: tracker.key === 'conv-1' }),
      );
      await afterDomUpdate();
    };
    const outcome = await trackEarlierLoad(tracker, 'conv-1', () => runEarlierPage(host, 0));
    expect(seenInFlight).toEqual(['conv-1']);
    expect(prependDetected).toEqual([true]);
    expect(tracker.key).toBeNull();
    expect(outcome.status).toBe('applied');
  });

  it('任务抛错也清除在途标记；被其它键接管时不误清', async () => {
    const tracker: EarlierLoadTracker = { key: null };
    await expect(
      trackEarlierLoad(tracker, 'conv-1', async () => {
        expect(tracker.key).toBe('conv-1');
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(tracker.key).toBeNull();

    const other = { key: 'conv-2' };
    await trackEarlierLoad(other, 'conv-1', async () => {
      other.key = 'conv-9';
    });
    expect(other.key).toBe('conv-9');
  });
});

describe('MessageList 接线', () => {
  const source = readFileSync(new URL('./MessageList.svelte', import.meta.url), 'utf8');

  it('滚动与贴底后都会尝试自动加载，不再渲染正常态的加载按钮', () => {
    expect(source).toContain('maybeAutoLoadEarlier();');
    expect(source).toContain('shouldAutoLoadEarlier(earlierAutoLoadInput(el, view))');
    expect(source).not.toContain('onclick={() => void session.loadEarlier()}');
    expect(source).toContain('onclick={retryLoadEarlier}');
    expect(source).toContain('failedEarlierView === view');
  });

  it('滚动容器显式关闭原生 overflow-anchor，锚点补偿走内容坐标', () => {
    expect(source).toContain('overflow-anchor: none');
    expect(source).toContain('runEarlierPage(host, generationBefore)');
    expect(source).toContain('contentTopFromViewport(row.top, el.scrollTop)');
    expect(source).toContain(
      'contentTopFromViewport(anchorNode.getBoundingClientRect().top, el.scrollTop)',
    );
  });

  it('前插判定识别「之前无可见消息」的加载在途场景', () => {
    expect(source).toContain('isEarlierPrepend(previous, current');
    expect(source).toContain('earlierLoadInFlight: earlierLoadTracker.key === key');
  });

  it('顶部槽位在发起加载时保留、applied 后保持，非 applied 回滚（受 shouldRenderEarlierSlot 判定）', () => {
    expect(source).toContain('shouldRenderEarlierSlot(');
    expect(source).toContain('beginEarlierSlotHold(earlierSlotHold, viewKey)');
    expect(source).toContain('settleEarlierSlotHold(earlierSlotHold, viewKey, outcome)');
    expect(source.indexOf('beginEarlierSlotHold')).toBeLessThan(
      source.indexOf('const outcome = await trackEarlierLoad'),
    );
    expect(source).toContain('isEarlierSlotHeld(earlierSlotHold.held, transcriptKey)');
    expect(source).not.toContain('holdEarlierSlotView');
    expect(source).not.toContain('shouldHoldEarlierSlot(outcome)');
    expect(source).toContain('{#if earlierSlotVisible}');
  });

  it('在途加载标记经由 trackEarlierLoad 跨越 tick，并在 tick 前不提前清除', () => {
    expect(source).toContain('trackEarlierLoad(earlierLoadTracker, viewKey');
    expect(source).toContain('earlierLoadInFlight: earlierLoadTracker.key === key');
    expect(source).toContain('loadingThisView:');
    expect(source).not.toContain('loadingEarlierView');
  });

  it('关闭原生 overflow-anchor 的取舍与补偿路径在注释中写明', () => {
    expect(source).toContain('overflow-anchor: none 的取舍');
    expect(source).toContain('scrollToBottom()');
    expect(source).toContain('短列表跳过补偿、保持贴底');
  });

  it('加载中文案在两个语言包均有定义', () => {
    const zh = readFileSync(new URL('../../i18n/locales/zh-CN.ts', import.meta.url), 'utf8');
    const en = readFileSync(new URL('../../i18n/locales/en-US.ts', import.meta.url), 'utf8');
    expect(zh).toContain("'chats.loadingEarlier':");
    expect(en).toContain("'chats.loadingEarlier':");
  });
});
