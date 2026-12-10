import { extensionOf } from './artifact-kind';

/**
 * 文件卡「打开」动作的渲染层入口（D95 扩展）：
 * - `openFileDefault` 交给系统默认程序（主进程 `shell.openPath`）；
 * - `openFileWith` 交给用户在「打开方式」下拉里选定的本机应用；
 * - `revealFile` 在文件管理器中显示；
 * - `fileOpenApps` 枚举本机可打开该文件的应用（主进程按 LaunchServices 查，
 *   渲染层按扩展名缓存一分钟——同一类型文件的下拉菜单内容一致）。
 *
 * 错误不在这里吞：调用方决定 toast 文案。web 端点的垫片返回空列表 / no-op。
 */

export interface FileOpenApp {
  path: string;
  name: string;
  /** 应用图标 data URL；主进程拿不到时 null（UI 用通用图标）。 */
  icon: string | null;
}

const CACHE_TTL_MS = 60_000;

// 刻意用普通 Map（非响应式）：这是短命查询缓存，组件不从这里派生状态。
const cache = new Map<string, { at: number; apps: FileOpenApp[] }>();
const pending = new Map<string, Promise<FileOpenApp[]>>();

function cacheKeyOf(filePath: string): string {
  const ext = extensionOf(filePath);
  return ext.length > 0 ? ext : '*';
}

/** 本机可以打开该文件的应用（失败 / 非 macOS = 空列表，只保留默认打开）。 */
export async function fileOpenApps(filePath: string): Promise<FileOpenApp[]> {
  const key = cacheKeyOf(filePath);
  const hit = cache.get(key);
  if (hit !== undefined && Date.now() - hit.at < CACHE_TTL_MS) return hit.apps;
  const inflight = pending.get(key);
  if (inflight !== undefined) return await inflight;
  const load = (async (): Promise<FileOpenApp[]> => {
    try {
      const apps = await window.kepcup.listFileApps(filePath);
      const normalized = apps.map((app) => ({
        path: app.path,
        name: app.name,
        icon: app.icon ?? null,
      }));
      cache.set(key, { at: Date.now(), apps: normalized });
      return normalized;
    } catch {
      return [];
    }
  })();
  pending.set(key, load);
  try {
    return await load;
  } finally {
    pending.delete(key);
  }
}

/** 用系统默认程序打开（主进程失败时 reject，调用方提示）。 */
export async function openFileDefault(filePath: string): Promise<void> {
  await window.kepcup.openPath(filePath);
}

/** 用下拉里选定的应用打开。 */
export async function openFileWith(filePath: string, appPath: string): Promise<void> {
  await window.kepcup.openWithApp(filePath, appPath);
}

/** 在系统文件管理器中定位文件。 */
export async function revealFile(filePath: string): Promise<void> {
  await window.kepcup.showItemInFolder(filePath);
}
