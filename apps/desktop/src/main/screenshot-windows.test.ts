import { describe, expect, it, vi } from 'vitest';
import {
  MAC_WINDOW_LIST_JXA_SCRIPT,
  SCREENSHOT_WINDOW_LIST_FAILURE_BACKOFF_MS,
  SCREENSHOT_WINDOW_LIST_TTL_MS,
  createScreenshotWindowEnumerator,
  parseMacWindowList,
  parseMacWindowListOutput,
  type ExecFileText,
} from './screenshot-windows';

const RAW_WINDOWS = [
  {
    owner: 'KepCup',
    title: 'KepCup',
    pid: 100,
    layer: 0,
    alpha: 1,
    x: 10,
    y: 20,
    w: 800,
    h: 600,
  },
  {
    owner: 'Safari',
    title: 'Example',
    pid: 200,
    layer: 0,
    alpha: 1,
    x: 100.4,
    y: 60.6,
    w: 500.2,
    h: 400.4,
  },
  { owner: 'Dock', title: 'Dock', pid: 300, layer: 0, alpha: 1, x: 0, y: 0, w: 800, h: 60 },
  { owner: 'Float', title: 'Menu', pid: 400, layer: 5, alpha: 1, x: 0, y: 0, w: 300, h: 300 },
  { owner: 'Invisible', title: '', pid: 500, layer: 0, alpha: 0, x: 0, y: 0, w: 300, h: 300 },
  { owner: 'Tiny', title: 'Tip', pid: 600, layer: 0, alpha: 1, x: 0, y: 0, w: 10, h: 10 },
  { owner: '', title: 'X', pid: 700, layer: 0, alpha: 1, x: 0, y: 0, w: 300, h: 300 },
  { owner: 'Terminal', title: 'zsh', pid: 800, layer: 0, alpha: 1, x: 0, y: 0, w: 640, h: 480 },
];

describe('screenshot-windows 窗口枚举', () => {
  it('parseMacWindowList：只保留 layer 0 / 可见 / 非排除 pid / 非系统 / 足够大的窗口，保持 z 序与取整', () => {
    const result = parseMacWindowList(RAW_WINDOWS, { excludePids: [100] });
    expect(result).toEqual([
      { ownerName: 'Safari', title: 'Example', bounds: { x: 100, y: 61, width: 500, height: 400 } },
      { ownerName: 'Terminal', title: 'zsh', bounds: { x: 0, y: 0, width: 640, height: 480 } },
    ]);
  });

  it('parseMacWindowList：缺字段 / 非法值 / 非数组安全丢弃；maxCount 截断', () => {
    expect(parseMacWindowList(null)).toEqual([]);
    expect(parseMacWindowList('x')).toEqual([]);
    expect(
      parseMacWindowList([
        null,
        { owner: 'A', layer: 0, alpha: 1, x: 0, y: 0, w: Number.NaN, h: 100 },
        // 缺 layer 的条目直接丢弃（不按 layer 0 放行）。
        { owner: 'NoLayer', alpha: 1, x: 0, y: 0, w: 100, h: 100 },
        { owner: 'B', layer: 0, alpha: 1, x: 0, y: 0, w: 100, h: 100 },
        { owner: 'C', layer: 0, alpha: 1, x: 0, y: 0, w: 100, h: 100 },
      ]),
    ).toHaveLength(2);
    expect(
      parseMacWindowList(
        [
          { owner: 'A', layer: 0, alpha: 1, x: 0, y: 0, w: 100, h: 100 },
          { owner: 'B', layer: 0, alpha: 1, x: 0, y: 0, w: 100, h: 100 },
        ],
        { maxCount: 1 },
      ),
    ).toHaveLength(1);
  });

  it('parseMacWindowList：保留 KepCup 主窗口作为候选，按锁定标题排除截图工具自身窗口', () => {
    const result = parseMacWindowList([
      {
        owner: 'KepCup',
        title: 'KepCup Screenshot',
        pid: 900,
        layer: 0,
        alpha: 1,
        x: 0,
        y: 0,
        w: 800,
        h: 600,
      },
      {
        owner: 'KepCup',
        title: 'KepCup',
        pid: 900,
        layer: 0,
        alpha: 1,
        x: 10,
        y: 20,
        w: 800,
        h: 600,
      },
      {
        owner: 'Safari',
        title: 'Example',
        pid: 200,
        layer: 0,
        alpha: 1,
        x: 100,
        y: 100,
        w: 500,
        h: 400,
      },
    ]);
    expect(result.map((w) => w.title)).toEqual(['KepCup', 'Example']);
    expect(result[0]).toMatchObject({
      ownerName: 'KepCup',
      bounds: { x: 10, y: 20, width: 800, height: 600 },
    });
    // 也可以按调用方自定义的排除标题过滤
    expect(
      parseMacWindowList(
        [
          {
            owner: 'Safari',
            title: 'Example',
            pid: 1,
            layer: 0,
            alpha: 1,
            x: 0,
            y: 0,
            w: 100,
            h: 100,
          },
        ],
        { excludeTitles: ['Example'] },
      ),
    ).toEqual([]);
  });

  it('parseMacWindowListOutput：容忍 osascript 输出的前后杂讯', () => {
    const text = `warning: something\n${JSON.stringify(RAW_WINDOWS.slice(1, 2))}\n`;
    expect(parseMacWindowListOutput(text)).toEqual([
      { ownerName: 'Safari', title: 'Example', bounds: { x: 100, y: 61, width: 500, height: 400 } },
    ]);
    expect(parseMacWindowListOutput('')).toEqual([]);
    expect(parseMacWindowListOutput('not json')).toEqual([]);
    expect(parseMacWindowListOutput('[{"owner": bad}]')).toEqual([]);
  });

  it('JXA 脚本覆盖在屏窗口查询要点', () => {
    expect(MAC_WINDOW_LIST_JXA_SCRIPT).toContain('CGWindowListCopyWindowInfo');
    expect(MAC_WINDOW_LIST_JXA_SCRIPT).toContain('kCGWindowListOptionOnScreenOnly');
    expect(MAC_WINDOW_LIST_JXA_SCRIPT).toContain('kCGWindowListExcludeDesktopElements');
    expect(MAC_WINDOW_LIST_JXA_SCRIPT).toContain('kCGWindowBounds');
  });

  it('枚举器：darwin 走 osascript + JXA，按调用方给定 pid 排除，TTL 内命中缓存', async () => {
    let now = 1000;
    const exec = vi.fn<ExecFileText>(() =>
      Promise.resolve({ stdout: JSON.stringify(RAW_WINDOWS), stderr: '' }),
    );
    const enumerator = createScreenshotWindowEnumerator({
      platform: 'darwin',
      execFileText: exec,
      now: () => now,
      excludePids: [100],
      cacheTtlMs: 500,
      timeoutMs: 1234,
    });
    const first = await enumerator.list();
    expect(first.map((w) => w.ownerName)).toEqual(['Safari', 'Terminal']);
    expect(exec).toHaveBeenCalledTimes(1);
    const [file, args, options] = exec.mock.calls[0]!;
    expect(file).toBe('osascript');
    expect(args.slice(0, 3)).toEqual(['-l', 'JavaScript', '-e']);
    expect(args[3]).toContain('CGWindowListCopyWindowInfo');
    expect(options.timeout).toBe(1234);

    now = 1200;
    await enumerator.list();
    expect(exec).toHaveBeenCalledTimes(1);

    now = 1600;
    await enumerator.list();
    expect(exec).toHaveBeenCalledTimes(2);

    await enumerator.list({ force: true });
    expect(exec).toHaveBeenCalledTimes(3);
  });

  it('枚举器：并发请求单飞共享同一次枚举', async () => {
    let resolveExec: ((value: { stdout: string; stderr: string }) => void) | null = null;
    const exec = vi.fn<ExecFileText>(
      () =>
        new Promise((resolve) => {
          resolveExec = resolve;
        }),
    );
    const enumerator = createScreenshotWindowEnumerator({
      platform: 'darwin',
      execFileText: exec,
    });
    const a = enumerator.list();
    const b = enumerator.list();
    expect(exec).toHaveBeenCalledTimes(1);
    resolveExec!({ stdout: JSON.stringify(RAW_WINDOWS.slice(1, 2)), stderr: '' });
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toEqual(rb);
    expect(ra).toHaveLength(1);
  });

  it('枚举器：失败静默降级为空列表并按失败退避（5s）重试；非 darwin 不执行命令', async () => {
    let now = 0;
    let fail = true;
    const exec = vi.fn<ExecFileText>(() =>
      fail ? Promise.reject(new Error('boom')) : Promise.resolve({ stdout: '[]', stderr: '' }),
    );
    const enumerator = createScreenshotWindowEnumerator({
      platform: 'darwin',
      execFileText: exec,
      now: () => now,
      cacheTtlMs: 100,
    });
    await expect(enumerator.list()).resolves.toEqual([]);
    fail = false;
    // 失败退避（默认 5s）内不重复拉起进程，即使已超过普通 TTL。
    await expect(enumerator.list()).resolves.toEqual([]);
    expect(exec).toHaveBeenCalledTimes(1);
    now = 200;
    await expect(enumerator.list()).resolves.toEqual([]);
    expect(exec).toHaveBeenCalledTimes(1);
    now = 5000;
    await expect(enumerator.list()).resolves.toEqual([]);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec.mock.calls[1]![1][0]).toBe('-l');
    // 成功后按普通 TTL 缓存
    now = 5050;
    await expect(enumerator.list()).resolves.toEqual([]);
    expect(exec).toHaveBeenCalledTimes(2);
    now = 5200;
    await expect(enumerator.list()).resolves.toEqual([]);
    expect(exec).toHaveBeenCalledTimes(3);

    // 默认 TTL 2s 覆盖 overlay 1s 轮询周期，不逐轮拉起 osascript。
    expect(SCREENSHOT_WINDOW_LIST_TTL_MS).toBeGreaterThanOrEqual(1500);
    expect(SCREENSHOT_WINDOW_LIST_FAILURE_BACKOFF_MS).toBe(5000);

    const nonDarwinExec = vi.fn<ExecFileText>(() => Promise.resolve({ stdout: '[]', stderr: '' }));
    const linux = createScreenshotWindowEnumerator({
      platform: 'linux',
      execFileText: nonDarwinExec,
    });
    await expect(linux.list()).resolves.toEqual([]);
    linux.prewarm();
    expect(nonDarwinExec).not.toHaveBeenCalled();
  });

  it('prewarm 触发一次枚举；dispose 后不再执行命令', async () => {
    const exec = vi.fn<ExecFileText>(() => Promise.resolve({ stdout: '[]', stderr: '' }));
    const enumerator = createScreenshotWindowEnumerator({
      platform: 'darwin',
      execFileText: exec,
    });
    enumerator.prewarm();
    await Promise.resolve();
    expect(exec).toHaveBeenCalledTimes(1);
    enumerator.dispose();
    await expect(enumerator.list({ force: true })).resolves.toEqual([]);
    expect(exec).toHaveBeenCalledTimes(1);
  });
});
