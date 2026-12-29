import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  EARLIER_AUTO_LOAD_THRESHOLD_PX,
  MAX_CONSECUTIVE_EMPTY_EARLIER_PAGES,
  anchoredScrollTop,
  compensatedScrollTop,
  contentTopFromViewport,
  firstVisibleRowIndex,
  hasVisibleEarlierProgress,
  isAtBottomForEarlierAutoLoad,
  isEarlierPrepend,
  nextEmptyEarlierPageStreak,
  runEarlierPage,
  shouldAutoLoadEarlier,
  shouldContinueEarlierAutoLoad,
  shouldRenderEarlierSlot,
  type AnchorCapture,
  type AnchorMeasurement,
  type EarlierPageHost,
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

function createFakeHost(options: FakeHostOptions = {}) {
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
    expect(source).toContain('earlierLoadInFlight: loadingEarlierView === session.view');
  });

  it('顶部槽位在开始加载后保留，并受 shouldRenderEarlierSlot 判定', () => {
    expect(source).toContain('shouldRenderEarlierSlot(');
    expect(source).toContain('holdEarlierSlotView = view');
    expect(source).toContain('{#if earlierSlotVisible}');
  });

  it('加载中文案在两个语言包均有定义', () => {
    const zh = readFileSync(new URL('../../i18n/locales/zh-CN.ts', import.meta.url), 'utf8');
    const en = readFileSync(new URL('../../i18n/locales/en-US.ts', import.meta.url), 'utf8');
    expect(zh).toContain("'chats.loadingEarlier':");
    expect(en).toContain("'chats.loadingEarlier':");
  });
});
