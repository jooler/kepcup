import { describe, expect, test } from 'vitest';
import {
  clampSidebarWidth,
  clampRightPanelSize,
  effectiveSidebarWidth,
  isSidebarCollapsed,
  loadRightPanelSize,
  maxSidebarWidthFor,
  nextPanelDrawer,
  saveRightPanelSize,
  sideBySideChatWidth,
  loadSidebarWidth,
  saveSidebarWidth,
  settleSidebarWidth,
  wideRightPanelDefaultPercent,
  wideRightPanelDefaultResizePercent,
  wideRightPanelDefaultWidth,
  PANEL_DRAWER_CHAT_ENTER_WIDTH,
  PANEL_DRAWER_CHAT_EXIT_WIDTH,
  PANEL_DRAWER_WIDTH,
  RIGHT_PANEL_SIZE_STORAGE_KEY,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_WIDTH_STORAGE_KEY,
  WIDE_CHAT_MIN_WIDTH,
  WIDE_RIGHT_PANEL_DEFAULT_MAX_WIDTH,
  WIDE_RIGHT_PANEL_DEFAULT_SHARE,
  WIDE_RIGHT_PANEL_MIN_SIZE_PERCENT,
  WIDE_RIGHT_PANEL_MIN_WIDTH,
  type WidthStorage,
} from './sidebar-layout';

/** 极简 localStorage 替身（node 环境无 DOM）。 */
function fakeStorage(initial: Record<string, string> = {}): WidthStorage & {
  store: Map<string, string>;
} {
  const store = new Map(Object.entries(initial));
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => void store.set(key, value),
  };
}

describe('clampSidebarWidth', () => {
  test('夹取到 [最小宽, 最大宽] 并取整', () => {
    expect(clampSidebarWidth(120)).toBe(120);
    expect(clampSidebarWidth(10)).toBe(SIDEBAR_MIN_WIDTH);
    expect(clampSidebarWidth(9999)).toBe(SIDEBAR_MAX_WIDTH);
    expect(clampSidebarWidth(160.6)).toBe(161);
  });

  test('非法值回退默认宽', () => {
    expect(clampSidebarWidth(Number.NaN)).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(clampSidebarWidth(Number.POSITIVE_INFINITY)).toBe(SIDEBAR_DEFAULT_WIDTH);
  });
});

describe('settleSidebarWidth', () => {
  test('低于吸附阈值收成最小宽（图标模式）', () => {
    expect(settleSidebarWidth(10)).toBe(SIDEBAR_MIN_WIDTH);
    expect(settleSidebarWidth(159)).toBe(SIDEBAR_MIN_WIDTH);
    // 已经是最小宽（图标模式）松手不回弹
    expect(settleSidebarWidth(SIDEBAR_MIN_WIDTH)).toBe(SIDEBAR_MIN_WIDTH);
  });

  test('阈值及以上保持夹取结果', () => {
    expect(settleSidebarWidth(160)).toBe(160);
    expect(settleSidebarWidth(300)).toBe(300);
    expect(settleSidebarWidth(800)).toBe(SIDEBAR_MAX_WIDTH);
  });
});

describe('isSidebarCollapsed', () => {
  test('最小宽即图标模式，其余为展开', () => {
    expect(isSidebarCollapsed(SIDEBAR_MIN_WIDTH)).toBe(true);
    expect(isSidebarCollapsed(SIDEBAR_MIN_WIDTH + 1)).toBe(false);
    expect(isSidebarCollapsed(SIDEBAR_DEFAULT_WIDTH)).toBe(false);
  });
});

describe('loadSidebarWidth', () => {
  test('缺 key / 坏值 / 存储异常回退默认宽', () => {
    expect(loadSidebarWidth(fakeStorage())).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(loadSidebarWidth(fakeStorage({ [SIDEBAR_WIDTH_STORAGE_KEY]: 'oops' }))).toBe(
      SIDEBAR_DEFAULT_WIDTH,
    );
    expect(loadSidebarWidth(null)).toBe(SIDEBAR_DEFAULT_WIDTH);
  });

  test('合法值原样读取，越界值夹取', () => {
    expect(loadSidebarWidth(fakeStorage({ [SIDEBAR_WIDTH_STORAGE_KEY]: '320' }))).toBe(320);
    expect(loadSidebarWidth(fakeStorage({ [SIDEBAR_WIDTH_STORAGE_KEY]: '5' }))).toBe(
      SIDEBAR_MIN_WIDTH,
    );
  });
});

describe('saveSidebarWidth', () => {
  test('写入夹取后的整数值', () => {
    const storage = fakeStorage();
    saveSidebarWidth(storage, 260.4);
    expect(storage.store.get(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('260');
    saveSidebarWidth(storage, 9999);
    expect(storage.store.get(SIDEBAR_WIDTH_STORAGE_KEY)).toBe(String(SIDEBAR_MAX_WIDTH));
  });

  test('存储为 null / 抛异常时静默跳过', () => {
    expect(() => saveSidebarWidth(null, 300)).not.toThrow();
    expect(() =>
      saveSidebarWidth(
        {
          getItem: () => null,
          setItem: () => {
            throw new Error('quota');
          },
        },
        300,
      ),
    ).not.toThrow();
  });
});

describe('窗口宽度夹取（窄屏断点之上的宽屏区间 680 起）', () => {
  test('侧栏上限给聊天区留出最小可用宽度；大窗口不夹取', () => {
    expect(maxSidebarWidthFor(1280)).toBe(SIDEBAR_MAX_WIDTH);
    expect(maxSidebarWidthFor(680)).toBe(680 - WIDE_CHAT_MIN_WIDTH);
    expect(maxSidebarWidthFor(100)).toBe(SIDEBAR_MIN_WIDTH);
    expect(maxSidebarWidthFor(Number.NaN)).toBe(SIDEBAR_MAX_WIDTH);
  });

  test('持久化 420px + 650px 窗口：渲染宽被夹到聊天区仍 ≥ 最小可用宽', () => {
    const windowWidth = 650;
    const sidebar = effectiveSidebarWidth(420, windowWidth);
    expect(sidebar).toBe(windowWidth - WIDE_CHAT_MIN_WIDTH);
    expect(windowWidth - sidebar).toBeGreaterThanOrEqual(WIDE_CHAT_MIN_WIDTH);
    // 偏好值本身不被改写：窗口拉回去又恢复 420。
    expect(effectiveSidebarWidth(420, 1280)).toBe(420);
  });

  test('任意窗口宽 × 任意偏好宽：聊天区永远 ≥ 最小可用宽（窗口足够大时）', () => {
    for (let windowWidth = 640; windowWidth <= 1400; windowWidth += 20) {
      for (const stored of [SIDEBAR_MIN_WIDTH, SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MAX_WIDTH]) {
        const sidebar = effectiveSidebarWidth(stored, windowWidth);
        expect(windowWidth - sidebar).toBeGreaterThanOrEqual(WIDE_CHAT_MIN_WIDTH);
      }
    }
  });
});

describe('右栏默认宽度 min(41%, 430px)', () => {
  test('41% 不足 430px 时取 41%', () => {
    // 群组 1000：41% = 410 < 430。
    expect(wideRightPanelDefaultWidth(1000)).toBeCloseTo(410);
    expect(wideRightPanelDefaultPercent(1000)).toBeCloseTo(41);
    // 群组 1048：41% = 429.68 < 430，仍取 41%。
    expect(wideRightPanelDefaultWidth(1048)).toBeCloseTo(429.68);
    expect(wideRightPanelDefaultPercent(1048)).toBeCloseTo(41);
  });

  test('41% 恰好等于 430px 的临界点', () => {
    const groupWidth = WIDE_RIGHT_PANEL_DEFAULT_MAX_WIDTH / WIDE_RIGHT_PANEL_DEFAULT_SHARE;
    expect(WIDE_RIGHT_PANEL_DEFAULT_SHARE).toBe(0.41);
    expect(WIDE_RIGHT_PANEL_DEFAULT_MAX_WIDTH).toBe(430);
    expect(wideRightPanelDefaultWidth(groupWidth)).toBeCloseTo(430);
    expect(wideRightPanelDefaultPercent(groupWidth)).toBeCloseTo(41);
  });

  test('41% 超过 430px 时封顶 430px（百分比随之小于 41）', () => {
    expect(wideRightPanelDefaultWidth(1050)).toBe(430);
    expect(wideRightPanelDefaultPercent(1050)).toBeCloseTo((430 / 1050) * 100);
    expect(wideRightPanelDefaultWidth(1200)).toBe(430);
    expect(wideRightPanelDefaultPercent(1200)).toBeCloseTo((430 / 1200) * 100);
  });

  test('非法 / 非正群组宽：px 回退 0，百分比回退不设上限的 41%', () => {
    for (const bad of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(wideRightPanelDefaultWidth(bad)).toBe(0);
      expect(wideRightPanelDefaultPercent(bad)).toBeCloseTo(41);
    }
    // resize 占比同样回退 41（在 [20, 100] 内）。
    for (const bad of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(wideRightPanelDefaultResizePercent(bad)).toBeCloseTo(41);
    }
  });

  test('resize 占比夹到右栏 pane minSize 20：超宽屏不塌成吸附 / 收起', () => {
    expect(WIDE_RIGHT_PANEL_MIN_SIZE_PERCENT).toBe(20);
    // 临界：窗口 2430、默认侧栏 280 → 群组 2150，430px 恰好是 20%。
    const critical = 2430 - SIDEBAR_DEFAULT_WIDTH;
    expect(critical).toBe(2150);
    expect(wideRightPanelDefaultPercent(critical)).toBeCloseTo(20);
    expect(wideRightPanelDefaultResizePercent(critical)).toBeCloseTo(20);
    // 临界再宽 1px：原始占比略低于 20，被夹到 20（实际默认宽 = 20% 群组宽）。
    expect(wideRightPanelDefaultPercent(critical + 1)).toBeLessThan(20);
    expect(wideRightPanelDefaultResizePercent(critical + 1)).toBe(20);
    // 2560 / 3840 窗口（默认侧栏 280）：原始占比远低于 20，仍夹到 20。
    for (const windowWidth of [2560, 3840]) {
      const groupWidth = windowWidth - SIDEBAR_DEFAULT_WIDTH;
      expect(wideRightPanelDefaultPercent(groupWidth)).toBeLessThan(20);
      expect(wideRightPanelDefaultResizePercent(groupWidth)).toBe(20);
    }
    // 临界以内原样透传默认占比（不干预 41% / 430px 规则）。
    for (const groupWidth of [720, 1000, 1220, critical - 1]) {
      expect(wideRightPanelDefaultResizePercent(groupWidth)).toBeCloseTo(
        wideRightPanelDefaultPercent(groupWidth),
      );
    }
    // 任何输入都落在 [20, 100]。
    for (const groupWidth of [-1, 0, 1, 430, 1000, 2150, 2560, 3840, 10000]) {
      const percent = wideRightPanelDefaultResizePercent(groupWidth);
      expect(percent).toBeGreaterThanOrEqual(20);
      expect(percent).toBeLessThanOrEqual(100);
    }
  });
});

describe('右栏宽度持久化（kepcup.rightPanel.size）', () => {
  test('无记录 / 坏值 / 非正数 / 存储异常回退 null', () => {
    expect(RIGHT_PANEL_SIZE_STORAGE_KEY).toBe('kepcup.rightPanel.size');
    expect(loadRightPanelSize(fakeStorage())).toBeNull();
    expect(loadRightPanelSize(null)).toBeNull();
    for (const bad of ['', '  ', 'oops', 'NaN', '0', '-5']) {
      expect(loadRightPanelSize(fakeStorage({ [RIGHT_PANEL_SIZE_STORAGE_KEY]: bad }))).toBeNull();
    }
    expect(
      loadRightPanelSize({
        getItem: () => {
          throw new Error('denied');
        },
        setItem: () => {},
      }),
    ).toBeNull();
  });

  test('合法值原样读取，越界夹取到 [minSize, 100]', () => {
    expect(loadRightPanelSize(fakeStorage({ [RIGHT_PANEL_SIZE_STORAGE_KEY]: '38.65' }))).toBe(
      38.65,
    );
    expect(loadRightPanelSize(fakeStorage({ [RIGHT_PANEL_SIZE_STORAGE_KEY]: '30' }))).toBe(30);
    expect(clampRightPanelSize('5')).toBe(WIDE_RIGHT_PANEL_MIN_SIZE_PERCENT);
    expect(clampRightPanelSize('500')).toBe(100);
  });

  test('写入夹取后保留两位小数的值，非法 / 非正输入不写', () => {
    const storage = fakeStorage();
    saveRightPanelSize(storage, 38.65432);
    expect(storage.store.get(RIGHT_PANEL_SIZE_STORAGE_KEY)).toBe('38.65');
    expect(loadRightPanelSize(storage)).toBe(38.65);
    saveRightPanelSize(storage, 5);
    expect(storage.store.get(RIGHT_PANEL_SIZE_STORAGE_KEY)).toBe(
      String(WIDE_RIGHT_PANEL_MIN_SIZE_PERCENT),
    );
    saveRightPanelSize(storage, 500);
    expect(storage.store.get(RIGHT_PANEL_SIZE_STORAGE_KEY)).toBe('100');
    const before = storage.store.get(RIGHT_PANEL_SIZE_STORAGE_KEY);
    saveRightPanelSize(storage, 0);
    saveRightPanelSize(storage, Number.NaN);
    expect(storage.store.get(RIGHT_PANEL_SIZE_STORAGE_KEY)).toBe(before);
  });

  test('存储为 null / 抛异常时静默跳过', () => {
    expect(() => saveRightPanelSize(null, 30)).not.toThrow();
    expect(() =>
      saveRightPanelSize(
        {
          getItem: () => null,
          setItem: () => {
            throw new Error('quota');
          },
        },
        30,
      ),
    ).not.toThrow();
  });
});

describe('右栏形态（并排 / 覆盖抽屉，中窄窗口）', () => {
  test('并排对话可用宽 = 群组宽 − min(41%, 430px)；非法输入回退 0', () => {
    // 默认侧栏 280、窗口 1300：group 1020，41% = 418.2 < 430 → 对话 602。
    expect(sideBySideChatWidth(1300, 280)).toBe(602);
    // 大窗口封顶 430：窗口 1500、侧栏 280 → group 1220，对话 790。
    expect(sideBySideChatWidth(1500, 280)).toBe(790);
    // 抽屉固定宽 ≥ 右栏内容最小可用宽。
    expect(PANEL_DRAWER_WIDTH).toBeGreaterThanOrEqual(WIDE_RIGHT_PANEL_MIN_WIDTH);
    expect(sideBySideChatWidth(Number.NaN, 280)).toBe(0);
    expect(sideBySideChatWidth(280, 280)).toBe(0);
  });

  test('未在抽屉：对话可用宽 < 680 才进入；≥ 680 保持并排', () => {
    // 默认侧栏 280：进入窗口宽 1389（group 1109 − 封顶 430 = 679）进入，1390（680）保持并排。
    expect(nextPanelDrawer(false, 1390, 280)).toBe(false);
    expect(nextPanelDrawer(false, 1389, 280)).toBe(true);
    // 用户实测的挤压区间 900~1100 全部抽屉。
    for (const width of [900, 1000, 1100]) expect(nextPanelDrawer(false, width, 280)).toBe(true);
    expect(nextPanelDrawer(false, 1500, 280)).toBe(false);
    // 非法宽度一律并排。
    expect(nextPanelDrawer(false, Number.NaN, 280)).toBe(false);
  });

  test('已在抽屉：对话可用宽 ≥ 700 才退出；[680, 700) 滞回缓冲不翻转', () => {
    // 滞回方向：进入线低于退出线。
    expect(PANEL_DRAWER_CHAT_ENTER_WIDTH).toBeLessThan(PANEL_DRAWER_CHAT_EXIT_WIDTH);
    // 默认侧栏 280：1409（对话 699）保持抽屉，1410（对话 700）才退出。
    expect(nextPanelDrawer(true, 1409, 280)).toBe(true);
    expect(nextPanelDrawer(true, 1410, 280)).toBe(false);
    expect(nextPanelDrawer(true, 1390, 280)).toBe(true);
  });

  test('判定轴是对话可用宽：侧栏拖宽同样触发抽屉', () => {
    // 窗口 1500 本是并排（侧栏 280 → 对话 790）；侧栏拖到 420 后对话 650 < 680。
    expect(nextPanelDrawer(false, 1500, 420)).toBe(true);
    expect(nextPanelDrawer(false, 1500, 280)).toBe(false);
  });

  test('断点附近来回抖动不翻转（逐帧序列只翻转一次）', () => {
    let drawer = false;
    const flips: number[] = [];
    // 对话可用宽轴上 680 进 / 700 出：窗口序列在 1389 / 1410 两侧来回拖拽。
    for (const width of [1420, 1410, 1390, 1389, 1390, 1405, 1409, 1410, 1409]) {
      const next = nextPanelDrawer(drawer, width, 280);
      if (next !== drawer) flips.push(width);
      drawer = next;
    }
    // 1389 进入抽屉；1390~1409 滞回带内不翻转；1410 才退出；1409 回来不再进入。
    expect(flips).toEqual([1389, 1410]);
  });
});
