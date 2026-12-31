import { execFile } from 'node:child_process';
import type { ScreenshotRect, ScreenshotWindowCandidate } from './screenshot-capture';

/**
 * 截图 overlay「悬停应用窗口自动选区」的窗口枚举（主进程侧）：
 * - Electron 没有内建的应用窗口列表 / 边界 API；
 * - macOS 走系统自带 `osascript -l JavaScript`（JXA）调用 CoreGraphics 的
 *   `CGWindowListCopyWindowInfo`（只读、无需新增依赖/权限；窗口标题在未授予
 *   屏幕录制时会为空，但进程名与 bounds（全局 DIP 点）可用）；
 * - 其它平台暂不枚举，返回空列表 → overlay 自动降级为「仅手动拖拽 / 按显示器」。
 *
 * 结果按短 TTL 缓存并做单飞（overlay 在选区内移动时按需刷新，不会每次指针移动
 * 都拉起一次进程），任何失败都静默降级为空列表，不影响截图本身。
 */

/**
 * 缓存 TTL 略大于 overlay 的 1000ms 轮询周期：避免每次轮询都重新拉起 osascript。
 * 枚举失败时用更长的退避（5s），不按 TTL 频度重试。
 */
export const SCREENSHOT_WINDOW_LIST_TTL_MS = 2000;
export const SCREENSHOT_WINDOW_LIST_FAILURE_BACKOFF_MS = 5000;
export const SCREENSHOT_WINDOW_LIST_TIMEOUT_MS = 1500;
/** 过滤掉过小的浮动条 / 工具条；最小边 24 DIP。 */
export const SCREENSHOT_WINDOW_MIN_SIZE_DIP = 24;
/** 最多返回的窗口条数（防异常列表拖慢 IPC / 渲染）。 */
export const SCREENSHOT_WINDOW_MAX_COUNT = 200;
/**
 * 截图工具自身窗口（overlay / 钉图窗）的标题：窗口枚举时按标题排除它们，
 * 但保留 KepCup 主窗口作为正常候选（否则悬停主窗口区域会命中下层应用）。
 * 宿主创建这两类窗口时对 `page-title-updated` 调 preventDefault 锁定该标题，
 * 否则渲染入口的 `<title>KepCup</title>` 会把窗口标题改得与主窗口同名。
 */
export const SCREENSHOT_TOOL_WINDOW_TITLE = 'KepCup Screenshot';

/**
 * JXA 脚本：取在屏窗口（layer 0，排除桌面元素），输出 JSON 数组。
 * 字段直接来自 CGWindowListCopyWindowInfo（bounds 为全局显示点坐标，与 Electron
 * screen DIP 同空间）。
 */
export const MAC_WINDOW_LIST_JXA_SCRIPT = `
ObjC.import('CoreGraphics');
const opts = $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements;
const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(opts, $.kCGNullWindowID)));
const out = [];
for (const w of list) {
  if (w && typeof w === 'object') {
    out.push({
      owner: w.kCGWindowOwnerName,
      title: w.kCGWindowName,
      pid: w.kCGWindowOwnerPID,
      layer: w.kCGWindowLayer,
      alpha: w.kCGWindowAlpha,
      x: w.kCGWindowBounds ? w.kCGWindowBounds.X : undefined,
      y: w.kCGWindowBounds ? w.kCGWindowBounds.Y : undefined,
      w: w.kCGWindowBounds ? w.kCGWindowBounds.Width : undefined,
      h: w.kCGWindowBounds ? w.kCGWindowBounds.Height : undefined,
    });
  }
}
JSON.stringify(out);
`;

const EXCLUDED_OWNER_NAMES = new Set(['Window Server', 'Dock', 'Control Center', 'Spotlight']);

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function roundRect(rect: ScreenshotRect): ScreenshotRect {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

/**
 * 解析 JXA 输出的窗口列表：
 * - 只保留 layer 0、alpha > 0 的普通应用窗口（缺 layer 的条目直接丢弃）；
 * - 排除指定进程、截图工具自身窗口（按宿主锁定的标题 `KepCup Screenshot`）与已知
 *   系统进程、缺失 owner 的条目；KepCup 主窗口保留为正常候选；
 * - 宽高至少 SCREENSHOT_WINDOW_MIN_SIZE_DIP，并取整到 DIP 像素；
 * - 保持输入顺序（CGWindowList 为前到后 z 序）。
 */
export function parseMacWindowList(
  raw: unknown,
  options: {
    excludePids?: readonly number[];
    excludeTitles?: readonly string[];
    minSize?: number;
    maxCount?: number;
  } = {},
): ScreenshotWindowCandidate[] {
  if (!Array.isArray(raw)) return [];
  const excludePids = new Set(options.excludePids ?? []);
  const excludeTitles = new Set(options.excludeTitles ?? [SCREENSHOT_TOOL_WINDOW_TITLE]);
  const minSize = options.minSize ?? SCREENSHOT_WINDOW_MIN_SIZE_DIP;
  const maxCount = options.maxCount ?? SCREENSHOT_WINDOW_MAX_COUNT;
  const result: ScreenshotWindowCandidate[] = [];
  for (const item of raw) {
    if (result.length >= maxCount) break;
    if (typeof item !== 'object' || item === null) continue;
    const entry = item as Record<string, unknown>;
    const layer = finiteNumber(entry['layer']);
    if (layer === null || layer !== 0) continue;
    const alpha = finiteNumber(entry['alpha']);
    if (alpha !== null && alpha <= 0) continue;
    const pid = finiteNumber(entry['pid']);
    if (pid !== null && excludePids.has(pid)) continue;
    const owner = typeof entry['owner'] === 'string' ? entry['owner'].trim() : '';
    if (owner.length === 0 || EXCLUDED_OWNER_NAMES.has(owner)) continue;
    const rawTitle = typeof entry['title'] === 'string' ? entry['title'].trim() : '';
    if (rawTitle.length > 0 && excludeTitles.has(rawTitle)) continue;
    const x = finiteNumber(entry['x']);
    const y = finiteNumber(entry['y']);
    const width = finiteNumber(entry['w']);
    const height = finiteNumber(entry['h']);
    if (x === null || y === null || width === null || height === null) continue;
    const rect = roundRect({ x, y, width, height });
    if (rect.width < minSize || rect.height < minSize) continue;
    result.push({ ownerName: owner, title: rawTitle, bounds: rect });
  }
  return result;
}

/** 解析 JXA 输出字符串（`osascript` 偶发在 JSON 前后带空行 / 警告文本）。 */
export function parseMacWindowListOutput(
  stdout: string,
  options?: { excludePids?: readonly number[]; excludeTitles?: readonly string[] },
): ScreenshotWindowCandidate[] {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return [];
  // 找到最外层 JSON 数组，容忍 osascript 混入的警告行。
  const start = trimmed.indexOf('[');
  const end = trimmed.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  try {
    const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1));
    return parseMacWindowList(parsed, options);
  } catch {
    return [];
  }
}

export type ExecFileText = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

function defaultExecFileText(
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { timeout: options.timeout, maxBuffer: options.maxBuffer, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        resolve({ stdout: typeof stdout === 'string' ? stdout : '', stderr });
      },
    );
  });
}

export interface ScreenshotWindowEnumerator {
  list(options?: { force?: boolean }): Promise<ScreenshotWindowCandidate[]>;
  /** 预热：启动后台枚举一次，之后首次截图可命中缓存。 */
  prewarm(): void;
  dispose(): void;
}

export interface ScreenshotWindowEnumeratorDeps {
  platform?: NodeJS.Platform;
  execFileText?: ExecFileText;
  now?: () => number;
  excludePids?: readonly number[];
  excludeTitles?: readonly string[];
  cacheTtlMs?: number;
  failureBackoffMs?: number;
  timeoutMs?: number;
}

/**
 * 创建带 TTL 缓存与单飞的窗口枚举器：
 * - 仅 darwin 可用；其它平台 list() 永远返回 []；
 * - 并发调用共享同一次枚举；
 * - 失败（超时 / osascript 不可用 / 解析失败）静默返回 [] 并按 failureBackoffMs 退避。
 */
export function createScreenshotWindowEnumerator(
  deps: ScreenshotWindowEnumeratorDeps = {},
): ScreenshotWindowEnumerator {
  const platform = deps.platform ?? process.platform;
  const exec = deps.execFileText ?? defaultExecFileText;
  const now = deps.now ?? (() => Date.now());
  const excludePids = deps.excludePids ?? [];
  const excludeTitles = deps.excludeTitles ?? [SCREENSHOT_TOOL_WINDOW_TITLE];
  const ttl = deps.cacheTtlMs ?? SCREENSHOT_WINDOW_LIST_TTL_MS;
  const failureBackoff = deps.failureBackoffMs ?? SCREENSHOT_WINDOW_LIST_FAILURE_BACKOFF_MS;
  const timeout = deps.timeoutMs ?? SCREENSHOT_WINDOW_LIST_TIMEOUT_MS;
  let cached: ScreenshotWindowCandidate[] | null = null;
  let expiresAt = 0;
  let inflight: Promise<ScreenshotWindowCandidate[]> | null = null;
  let disposed = false;

  const fetchList = async (): Promise<{
    items: ScreenshotWindowCandidate[];
    failed: boolean;
  }> => {
    try {
      const { stdout } = await exec(
        'osascript',
        ['-l', 'JavaScript', '-e', MAC_WINDOW_LIST_JXA_SCRIPT],
        { timeout, maxBuffer: 1024 * 1024 },
      );
      return {
        items: parseMacWindowListOutput(stdout, { excludePids, excludeTitles }),
        failed: false,
      };
    } catch {
      return { items: [], failed: true };
    }
  };

  return {
    async list(options?: { force?: boolean }): Promise<ScreenshotWindowCandidate[]> {
      if (disposed || platform !== 'darwin') return [];
      const force = options?.force === true;
      if (!force && cached !== null && now() < expiresAt) return cached;
      if (inflight !== null) return inflight;
      inflight = fetchList()
        .then(({ items, failed }) => {
          if (!disposed) {
            cached = items;
            expiresAt = now() + (failed ? failureBackoff : ttl);
          }
          return items;
        })
        .finally(() => {
          inflight = null;
        });
      return inflight;
    },
    prewarm(): void {
      if (disposed || platform !== 'darwin') return;
      void this.list().catch(() => undefined);
    },
    dispose(): void {
      disposed = true;
      cached = null;
      inflight = null;
    },
  };
}
