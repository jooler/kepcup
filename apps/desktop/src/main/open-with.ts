import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * 「用其他应用打开」的宿主能力（D95 文件卡扩展）：文件列表右侧的打开按钮
 * 默认交给系统默认程序（`shell.openPath`），下拉菜单列出本机已安装、且能
 * 打开该文件的桌面应用。
 *
 * - macOS：LaunchServices（`NSWorkspace.URLsForApplicationsToOpenURL`，由 JXA
 *   调 ObjC 桥执行）——这正是 Finder「打开方式」菜单的数据源；启动走
 *   `open -a <bundle>`。
 * - Windows：不做注册表枚举（扩展名关联枚举会误报），下拉给系统「打开方式」
 *   选择器（`shell32.dll,OpenAs_RunDLL`）；默认打开失败且文件仍在时也转交它。
 * - Linux：`gio info` 取文件 MIME，`gio mime` 取注册了该类型的应用（默认应用
 *   在前），名称与 Hidden / NoDisplay / Terminal / 无文件字段码 / TryExec 缺失
 *   的过滤来自扫描 XDG `applications/` 的 `.desktop`；启动交给 GLib 的
 *   `gio launch`（GIO 自己展开 `Exec` 的字段码，参数数组不经 shell）。Flatpak
 *   构建里宿主应用不可见：经 `flatpak-spawn --host` 用宿主 GIO 查关联，并把
 *   宿主 `.desktop` 解析成绝对路径后启动（`gio launch` 不接受 desktop id）。
 *   没有等价的系统选择器；`gio`（glib2）缺失时降级为空列表。
 *
 * 渲染层传来的路径按不信任输入校验：目标必须是绝对路径，应用必须是
 * .app / .exe / .desktop 且真实存在，并且必须出现在刚才为该文件枚举出的
 * 白名单里（OpenWithAllowlist）。Linux 从不按可执行文件路径启动。
 */

export interface FileOpenApp {
  /** Application bundle / executable path (absolute). */
  path: string;
  /** 下拉菜单里的显示名（bundle 文件名，比 CFBundleName 更贴近用户认知）。 */
  name: string;
}

const OSA_TIMEOUT_MS = 5_000;
const OSA_MAX_BUFFER = 4 * 1024 * 1024;

/** Renderer-supplied target: absolute, non-empty. Exported for the IPC guard. */
export function isAbsoluteFilePath(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  return (platform === 'win32' ? path.win32 : path).isAbsolute(value);
}

/** The chosen application must look like an app bundle / launcher. */
export function isAppBundlePath(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  // Linux：只认 .desktop 启动器的绝对路径（由 GIO 按启动器自己的 Exec 启动，
  // `gio launch` 只接受文件名，不接受 desktop id），不开放任意可执行文件路径。
  if (platform === 'linux') {
    // Exercising the Linux branch on Windows only happens in tests, where the
    // temp dir is C:\...: accept the host's absolute-path rule too (on Linux
    // the host rule is posix, so behaviour is unchanged).
    const absolute =
      path.posix.isAbsolute(value) ||
      (process.platform === 'win32' && path.win32.isAbsolute(value));
    return value.toLowerCase().endsWith('.desktop') && absolute;
  }
  if (!isAbsoluteFilePath(value, platform)) return false;
  if (platform === 'darwin') return value.toLowerCase().endsWith('.app');
  // Windows：只认 .exe（execFile 不能直接跑 .bat/.cmd，且不引入 shell）。
  if (platform === 'win32') return /\.exe$/i.test(value);
  return false;
}

const OPEN_WITH_ALLOW_TTL_MS = 5 * 60 * 1000;
const OPEN_WITH_ALLOW_MAX = 64;

/**
 * 「打开方式」的服务端白名单：`shell:openWithApp` 只接受刚刚由
 * `shell:listFileApps` 为该目标枚举出来的应用（macOS bundle / Linux 的
 * .desktop 或桌面 id；Windows 的下拉走系统选择器，不走这里）。渲染层即使被
 * 攻破，也不能借这个 IPC 启动任意本地可执行文件。按目标路径 + TTL + LRU 上限保存。
 */
export class OpenWithAllowlist {
  readonly #entries = new Map<string, { at: number; apps: Set<string> }>();
  readonly #now: () => number;
  readonly #ttlMs: number;

  constructor(options: { now: () => number; ttlMs?: number }) {
    this.#now = options.now;
    this.#ttlMs = options.ttlMs ?? OPEN_WITH_ALLOW_TTL_MS;
  }

  remember(target: string, apps: readonly FileOpenApp[]): void {
    const now = this.#now();
    for (const [key, entry] of this.#entries) {
      if (now - entry.at > this.#ttlMs) this.#entries.delete(key);
    }
    // 重插到队尾：Map 按插入序，超限时从最旧的目标开始淘汰。
    this.#entries.delete(target);
    this.#entries.set(target, {
      at: now,
      apps: new Set(apps.map((app) => app.path)),
    });
    while (this.#entries.size > OPEN_WITH_ALLOW_MAX) {
      const oldest = this.#entries.keys().next();
      if (oldest.done === true) break;
      this.#entries.delete(oldest.value);
    }
  }

  allows(target: string, appPath: string, now: number = this.#now()): boolean {
    const entry = this.#entries.get(target);
    if (entry === undefined) return false;
    if (now - entry.at > this.#ttlMs) {
      this.#entries.delete(target);
      return false;
    }
    return entry.apps.has(appPath);
  }
}

/**
 * JXA 脚本：LaunchServices 返回「能打开该文件的全部应用」，按 bundle 文件名
 * 取显示名（`CFBundleName` 常被厂商写成产品代号，例如 Cursor 的 bundle 名
 * 是「Grok Build」，用户反而认不出）。路径用 JSON 编码进脚本文本，文件名里
 * 的引号 / 反斜杠不会破坏脚本。
 */
export function macAppListScript(target: string): string {
  return `ObjC.import('AppKit');
const target = $.NSURL.fileURLWithPath(${JSON.stringify(target)});
const urls = $.NSWorkspace.sharedWorkspace.URLsForApplicationsToOpenURL(target);
const out = [];
if (urls && !urls.isNil()) {
  for (let i = 0; i < urls.count; i += 1) {
    const p = ObjC.unwrap(urls.objectAtIndex(i).path);
    const base = p.split('/').pop() || p;
    out.push({ path: p, name: base.replace(/\\.app$/i, '') });
  }
}
JSON.stringify(out);`;
}

/**
 * Parses the JXA stdout; malformed / duplicate entries are dropped. Duplicate
 * paths are collapsed first, then duplicate display names keep the first entry
 * (LaunchServices lists every installed copy, e.g. two Qt versions both ship
 * `Linguist.app`; the menu cannot tell them apart).
 */
export function parseMacAppList(stdout: string): FileOpenApp[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seenPaths = new Set<string>();
  const seenNames = new Set<string>();
  const apps: FileOpenApp[] = [];
  for (const item of parsed) {
    if (item === null || typeof item !== 'object') continue;
    const record = item as { path?: unknown; name?: unknown };
    if (!isAppBundlePath(record.path, 'darwin')) continue;
    if (seenPaths.has(record.path)) continue;
    const rawName = record.name;
    const name =
      typeof rawName === 'string' && rawName.trim().length > 0
        ? rawName.trim()
        : path.basename(record.path, '.app');
    const nameKey = name.normalize('NFC').toLowerCase();
    if (seenNames.has(nameKey)) continue;
    seenPaths.add(record.path);
    seenNames.add(nameKey);
    apps.push({ path: record.path, name });
  }
  return apps;
}

function runOsaScript(script: string, timeoutMs: number = OSA_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', script],
      { timeout: timeoutMs, maxBuffer: OSA_MAX_BUFFER },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve(String(stdout));
          return;
        }
        const detail = String(stderr).trim() || error.message;
        console.warn(`[open-with] osascript failed: ${detail}`);
        resolve('');
      },
    );
  });
}

// --- macOS app icons -----------------------------------------------------------

/**
 * 下拉菜单图标边长（像素）。菜单里按 16px 展示，32px 在 2x 屏上仍然清晰。
 * 不用 Electron 的 `app.getFileIcon`：在 macOS 上它对 `.app` bundle 返回的是
 * 同一张通用空白文档图标（所有应用字节完全相同），菜单里看起来就是一排白块。
 * 直接问 `NSWorkspace.iconForFile` 才能拿到 LaunchServices / Dock 用的真实应用图标。
 */
const MAC_APP_ICON_SIZE = 32;
/** 32px PNG 的 base64 约 2–4KB；超过 64KB 视为异常输出直接丢弃。 */
const MAC_APP_ICON_BASE64_MAX = 64 * 1024;
/** 单次 JXA 调用的路径上限（分批取图，避免超长脚本与超大 stdout）。 */
const MAC_APP_ICON_BATCH_MAX = 64;
/** 取图超时短于应用枚举：下拉菜单不能为了图标把界面卡住 5 秒。 */
const MAC_APP_ICON_TIMEOUT_MS = 2_000;
/** 取图失败后的冷却时间：期间不再重复拉起 osascript。 */
const MAC_APP_ICON_FAILURE_TTL_MS = 60_000;
const MAC_APP_ICON_CACHE_MAX = 128;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND_CHUNK = Buffer.from([
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * JXA 脚本：批量取应用图标并缩放成 32px PNG（base64）。路径用 JSON 编码进
 * 脚本文本；单个应用取图失败只记入 errors，不影响其他条目。
 */
export function macAppIconsScript(paths: readonly string[]): string {
  return `ObjC.import('AppKit');
const paths = ${JSON.stringify(paths)};
const size = ${MAC_APP_ICON_SIZE};
const icons = {};
const errors = {};
for (let i = 0; i < paths.length; i += 1) {
  const p = paths[i];
  try {
    const image = $.NSWorkspace.sharedWorkspace.iconForFile(p);
    if (!image || image.isNil()) { errors[p] = 'iconForFile returned nil'; continue; }
    const rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, size, size, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
    if (!rep || rep.isNil()) { errors[p] = 'bitmap rep allocation failed'; continue; }
    const ctx = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep);
    if (!ctx || ctx.isNil()) { errors[p] = 'graphics context unavailable'; continue; }
    $.NSGraphicsContext.saveGraphicsState;
    try {
      $.NSGraphicsContext.setCurrentContext(ctx);
      image.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, size, size), $.NSZeroRect, $.NSCompositingOperationCopy, 1.0);
    } finally {
      $.NSGraphicsContext.restoreGraphicsState;
    }
    const png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $());
    if (!png || png.isNil()) { errors[p] = 'PNG encoding failed'; continue; }
    icons[p] = ObjC.unwrap(png.base64EncodedStringWithOptions(0));
  } catch (e) {
    errors[p] = String(e);
  }
}
JSON.stringify({ icons: icons, errors: errors });`;
}

/** Validates a complete, canonical PNG base64 payload (signature + IEND + cap). */
function isPngBase64(raw: string): boolean {
  if (raw.length === 0 || raw.length > MAC_APP_ICON_BASE64_MAX) return false;
  if (raw.length % 4 !== 0 || !BASE64_PATTERN.test(raw)) return false;
  const bytes = Buffer.from(raw, 'base64');
  if (bytes.length < PNG_SIGNATURE.length + PNG_IEND_CHUNK.length) return false;
  if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return false;
  if (!bytes.subarray(bytes.length - PNG_IEND_CHUNK.length).equals(PNG_IEND_CHUNK)) return false;
  return bytes.toString('base64') === raw;
}

export interface MacAppIconLookup {
  /** app path → PNG data URL. */
  icons: Map<string, string>;
  /** app path → failure message reported by the JXA script (truncated). */
  errors: Map<string, string>;
}

/**
 * Parses the JXA lookup output (`{ icons, errors }`). Only absolute `.app` bundle
 * keys with a complete PNG payload are kept; `icons` and `errors` are parsed
 * independently so diagnostics survive a malformed icon entry; malformed output
 * yields empty maps.
 */
export function parseMacAppIconLookup(stdout: string): MacAppIconLookup {
  const result: MacAppIconLookup = { icons: new Map(), errors: new Map() };
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return result;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return result;
  const record = parsed as { icons?: unknown; errors?: unknown };
  const rawIcons = record.icons;
  if (rawIcons !== null && typeof rawIcons === 'object' && !Array.isArray(rawIcons)) {
    for (const [appPath, raw] of Object.entries(rawIcons as Record<string, unknown>)) {
      if (!isAppBundlePath(appPath, 'darwin')) continue;
      if (typeof raw !== 'string' || !isPngBase64(raw)) continue;
      result.icons.set(appPath, `data:image/png;base64,${raw}`);
    }
  }
  const rawErrors = record.errors;
  if (rawErrors !== null && typeof rawErrors === 'object' && !Array.isArray(rawErrors)) {
    for (const [appPath, raw] of Object.entries(rawErrors as Record<string, unknown>)) {
      if (!isAppBundlePath(appPath, 'darwin') || typeof raw !== 'string') continue;
      result.errors.set(appPath, raw.slice(0, 200));
    }
  }
  return result;
}

/** Convenience wrapper returning only the validated icon data URLs. */
export function parseMacAppIcons(stdout: string): Map<string, string> {
  return parseMacAppIconLookup(stdout).icons;
}

export interface ListMacAppIconsOptions {
  /** Test seam: replaces the osascript runner. */
  runMac?: (script: string) => Promise<string>;
}

/**
 * 批量取本机 macOS 应用的图标（`app path → PNG data URL`）。非 `.app` 的路径
 * 会被过滤，重复路径去重，按批上限分段执行；脚本失败降级为空 Map（调用方
 * 回退通用应用图标），失败原因写日志便于排查。
 */
export async function listMacAppIcons(
  appPaths: readonly string[],
  options: ListMacAppIconsOptions = {},
): Promise<Map<string, string>> {
  const icons = new Map<string, string>();
  const paths = [
    ...new Set(appPaths.filter((value): value is string => isAppBundlePath(value, 'darwin'))),
  ];
  if (paths.length === 0) return icons;
  const run = options.runMac ?? ((script: string) => runOsaScript(script, MAC_APP_ICON_TIMEOUT_MS));
  for (let start = 0; start < paths.length; start += MAC_APP_ICON_BATCH_MAX) {
    const batch = paths.slice(start, start + MAC_APP_ICON_BATCH_MAX);
    try {
      const stdout = await run(macAppIconsScript(batch));
      const lookup = parseMacAppIconLookup(stdout);
      for (const [appPath, dataUrl] of lookup.icons) icons.set(appPath, dataUrl);
      for (const [appPath, message] of lookup.errors) {
        console.warn(`[open-with] app icon lookup failed for ${appPath}: ${message}`);
      }
    } catch (error) {
      console.warn(
        `[open-with] app icon lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return icons;
}

/**
 * 下拉图标缓存：只缓存成功取到的 data URL。失败路径进入短冷却（默认 60 秒），
 * 冷却期间不重复拉起 osascript；冷却结束后重试。相同路径的并发取图按路径合并
 * 为同一次 JXA 调用，互不相关的调用不互相排队。返回值用取图前的缓存快照 +
 * 本轮结果拼装，不因缓存淘汰丢掉已命中的图标（即使同批新图标把旧项挤出缓存）。
 */
export class MacAppIconCache {
  readonly #icons = new Map<string, string>();
  readonly #failedAt = new Map<string, number>();
  readonly #inflight = new Map<string, Promise<Map<string, string>>>();
  readonly #max: number;
  readonly #now: () => number;
  readonly #failureTtlMs: number;

  constructor(options: { max?: number; now?: () => number; failureTtlMs?: number } = {}) {
    this.#max = Math.max(1, options.max ?? MAC_APP_ICON_CACHE_MAX);
    this.#now = options.now ?? Date.now;
    this.#failureTtlMs = Math.max(0, options.failureTtlMs ?? MAC_APP_ICON_FAILURE_TTL_MS);
  }

  async attach<T extends { path: string }>(
    apps: readonly T[],
    options: ListMacAppIconsOptions = {},
  ): Promise<Array<T & { icon: string | null }>> {
    const snapshot = new Map(this.#icons);
    const now = this.#now();
    const missing = [
      ...new Set(
        apps
          .map((entry) => entry.path)
          .filter((appPath) => {
            if (this.#icons.has(appPath)) return false;
            const failedAt = this.#failedAt.get(appPath);
            return failedAt === undefined || now - failedAt >= this.#failureTtlMs;
          }),
      ),
    ];

    const toStart = missing.filter((appPath) => !this.#inflight.has(appPath));
    if (toStart.length > 0) {
      const promise = listMacAppIcons(toStart, options)
        .then((fetched) => {
          this.#storeFetched(toStart, fetched);
          return fetched;
        })
        .catch((error: unknown) => {
          console.warn(
            `[open-with] app icon lookup failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          const fetched = new Map<string, string>();
          this.#storeFetched(toStart, fetched);
          return fetched;
        });
      for (const appPath of toStart) this.#inflight.set(appPath, promise);
      void promise.finally(() => {
        for (const appPath of toStart) {
          if (this.#inflight.get(appPath) === promise) this.#inflight.delete(appPath);
        }
      });
    }

    const waiting = new Map<string, Promise<Map<string, string>>>();
    for (const appPath of missing) {
      const pending = this.#inflight.get(appPath);
      if (pending !== undefined) waiting.set(appPath, pending);
    }
    const results = await Promise.all([...new Set(waiting.values())]);
    const merged = new Map<string, string>();
    for (const map of results) {
      for (const [appPath, dataUrl] of map) merged.set(appPath, dataUrl);
    }

    return apps.map((entry) => ({
      ...entry,
      icon:
        merged.get(entry.path) ?? snapshot.get(entry.path) ?? this.#icons.get(entry.path) ?? null,
    }));
  }

  #storeFetched(requested: readonly string[], fetched: Map<string, string>): void {
    const finishedAt = this.#now();
    for (const [appPath, dataUrl] of fetched) {
      this.#failedAt.delete(appPath);
      this.#icons.delete(appPath);
      while (this.#icons.size >= this.#max) {
        const oldest = this.#icons.keys().next();
        if (oldest.done === true) break;
        this.#icons.delete(oldest.value);
      }
      this.#icons.set(appPath, dataUrl);
    }
    for (const appPath of requested) {
      if (fetched.has(appPath)) continue;
      // Re-insert at the tail so the failure map's order matches the latest failure.
      this.#failedAt.delete(appPath);
      this.#failedAt.set(appPath, finishedAt);
    }
    this.#pruneFailures();
  }

  #pruneFailures(): void {
    const now = this.#now();
    for (const [appPath, failedAt] of this.#failedAt) {
      if (now - failedAt >= this.#failureTtlMs) this.#failedAt.delete(appPath);
    }
    while (this.#failedAt.size > this.#max * 2) {
      const oldest = this.#failedAt.keys().next();
      if (oldest.done === true) break;
      this.#failedAt.delete(oldest.value);
    }
  }
}

// --- Linux: XDG desktop entries ------------------------------------------------

const LINUX_APPS_MAX = 30;
const DESKTOP_FILES_MAX = 512;
const DESKTOP_FILE_MAX_BYTES = 64 * 1024;
const DESKTOP_WALK_MAX_DEPTH = 4;
const GIO_TIMEOUT_MS = 5_000;
const GIO_MAX_BUFFER = 1024 * 1024;

/** One `.desktop` launcher, reduced to what the「打开方式」menu needs. */
export interface DesktopAppEntry {
  /** Absolute path of the `.desktop` file (the allowlist key and launch input). */
  path: string;
  name: string;
  mimeTypes: string[];
  exec: string;
  terminal: boolean;
  noDisplay: boolean;
  hidden: boolean;
  tryExec: string | null;
}

/** Desktop Entry string escape rules (`\s`, `\n`, `\t`, `\r`, `\\`). */
export function unescapeDesktopValue(value: string): string {
  return value.replace(/\\(.)/g, (_match, char: string) => {
    if (char === 's') return ' ';
    if (char === 'n') return '\n';
    if (char === 't') return '\t';
    if (char === 'r') return '\r';
    return char;
  });
}

/**
 * True when the launcher's `Exec` passes the target through (`%f` / `%F` /
 * `%u` / `%U`). `%%` is a literal percent, never a field code. We never expand
 * the line ourselves — GIO does when launching.
 */
export function execAcceptsFile(exec: string): boolean {
  return /%[fFuU]/.test(exec.replace(/%%/g, ''));
}

function desktopFlag(fields: ReadonlyMap<string, string>, key: string): boolean {
  return (fields.get(key) ?? '').trim().toLowerCase() === 'true';
}

/**
 * Parses one `[Desktop Entry]` section. Only base keys are read (localized
 * variants like `Name[zh_CN]` are skipped — the menu uses the canonical name);
 * a non-Application type, a missing Exec or an empty file yields null.
 */
export function parseDesktopEntry(text: string, filePath = ''): DesktopAppEntry | null {
  const fields = new Map<string, string>();
  let inEntry = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      inEntry = line === '[Desktop Entry]';
      continue;
    }
    if (!inEntry) continue;
    const equal = line.indexOf('=');
    if (equal <= 0) continue;
    const key = line.slice(0, equal).trim();
    if (key.includes('[')) continue;
    if (!fields.has(key)) fields.set(key, unescapeDesktopValue(line.slice(equal + 1).trim()));
  }
  if ((fields.get('Type') ?? 'Application') !== 'Application') return null;
  const exec = (fields.get('Exec') ?? '').trim();
  if (exec.length === 0) return null;
  const name =
    (fields.get('Name') ?? '').trim() || path.posix.basename(filePath, '.desktop') || exec;
  const mimeTypes = (fields.get('MimeType') ?? '')
    .split(';')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  const tryExec = (fields.get('TryExec') ?? '').trim();
  return {
    path: filePath,
    name,
    mimeTypes,
    exec,
    terminal: desktopFlag(fields, 'Terminal'),
    noDisplay: desktopFlag(fields, 'NoDisplay'),
    hidden: desktopFlag(fields, 'Hidden'),
    tryExec: tryExec.length > 0 ? tryExec : null,
  };
}

/** True for an absolute path to an executable regular file. */
function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Finds an executable on PATH (TryExec / gio lookup). Absolute names are checked as-is. */
export function resolveOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (name.includes('/')) return isExecutableFile(name) ? name : null;
  const pathEnv = env.PATH ?? '';
  for (const dir of pathEnv.split(path.posix.delimiter)) {
    if (dir.length === 0) continue;
    const candidate = path.posix.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Application directories in XDG lookup order (`XDG_DATA_HOME` first, then
 * `XDG_DATA_DIRS`), plus the Flatpak / Snap export directories that desktop
 * sessions do not always list in `XDG_DATA_DIRS`.
 */
export function xdgApplicationDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.HOME !== undefined && env.HOME.startsWith('/') ? env.HOME : homedir();
  const dataHome =
    env.XDG_DATA_HOME !== undefined && env.XDG_DATA_HOME.startsWith('/')
      ? env.XDG_DATA_HOME
      : path.posix.join(home, '.local', 'share');
  // XDG: unset AND empty both mean the default search path.
  const dataDirsValue =
    env.XDG_DATA_DIRS !== undefined && env.XDG_DATA_DIRS.length > 0
      ? env.XDG_DATA_DIRS
      : '/usr/local/share:/usr/share';
  const dataDirs = dataDirsValue.split(':').filter((dir) => dir.startsWith('/'));
  const dirs = [
    path.posix.join(dataHome, 'applications'),
    ...dataDirs.map((dir) => path.posix.join(dir, 'applications')),
    path.posix.join(home, '.local/share/flatpak/exports/share/applications'),
    '/var/lib/flatpak/exports/share/applications',
    '/var/lib/snapd/desktop/applications',
  ];
  return [...new Set(dirs)];
}

/**
 * Desktop entries under `dirs`, keyed by desktop id. Earlier directories shadow
 * later ones by id (`Hidden=true` therefore also shadows the system entry it
 * deletes); the scan is bounded (file count, per-file size, depth).
 */
export function collectDesktopEntries(dirs: readonly string[]): Map<string, DesktopAppEntry> {
  const entries = new Map<string, DesktopAppEntry>();
  const seenIds = new Set<string>();
  let scanned = 0;
  const walk = (root: string, dir: string, depth: number): void => {
    if (scanned >= DESKTOP_FILES_MAX) return;
    let listing;
    try {
      listing = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    listing.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of listing) {
      if (scanned >= DESKTOP_FILES_MAX) return;
      const file = path.posix.join(dir, item.name);
      if (item.isDirectory()) {
        if (depth < DESKTOP_WALK_MAX_DEPTH) walk(root, file, depth + 1);
        continue;
      }
      if (!item.isFile() || !item.name.toLowerCase().endsWith('.desktop')) continue;
      scanned += 1;
      // Desktop ids keep the `.desktop` suffix; subdirectories join with `-`.
      const id = file
        .slice(root.length + 1)
        .split('/')
        .join('-');
      if (seenIds.has(id)) continue;
      // The first file with this id wins even when it is hidden / unparsable.
      seenIds.add(id);
      let text: string;
      try {
        const info = statSync(file);
        if (info.size > DESKTOP_FILE_MAX_BYTES) continue;
        text = readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      const parsed = parseDesktopEntry(text, file);
      if (parsed !== null) entries.set(id, parsed);
    }
  };
  for (const dir of dirs) walk(dir, dir, 0);
  return entries;
}

/**
 * Desktop ids `gio mime <type>` reports — the default app first, then the
 * registered / recommended apps. Only the trailing desktop id of each line is
 * taken, so the localized headers do not matter; order is preserved.
 */
export function parseGioMimeApps(stdout: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of stdout.split(/\r?\n/)) {
    const match = /([A-Za-z0-9._+-]+\.desktop)\s*$/u.exec(raw.trim());
    const id = match?.[1];
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/** `org.gnome.TextEditor.desktop` → `TextEditor` (host apps whose file is not visible). */
export function prettifyDesktopId(id: string): string {
  const base =
    id
      .replace(/\.desktop$/i, '')
      .split('.')
      .pop() ?? id;
  return base.length === 0 ? id : `${base[0]!.toUpperCase()}${base.slice(1)}`;
}

/**
 * The menu for the ids `gio mime` returned. A visible desktop entry is checked
 * for the usual exclusions (hidden / no-display / terminal / no file field
 * code / missing TryExec); an id whose file is not visible in this process
 * (a host app inside the Flatpak sandbox) needs an absolute host `.desktop`
 * path from `hostPaths` — `gio launch` takes a filename, never a desktop id —
 * and is dropped otherwise. Duplicate display names keep the first (the
 * default app comes first in the `gio mime` order).
 */
export function linuxAppsForMimeIds(
  ids: readonly string[],
  entries: ReadonlyMap<string, DesktopAppEntry>,
  env: NodeJS.ProcessEnv = process.env,
  max: number = LINUX_APPS_MAX,
  options: {
    /** Flatpak 沙箱里的 PATH 不是宿主 PATH：TryExec 交给宿主 GIO 的关联结果。 */
    skipTryExec?: boolean;
    /** 宿主 `.desktop` 绝对路径（id → path），Flatpak 分支由宿主解析。 */
    hostPaths?: ReadonlyMap<string, string>;
  } = {},
): FileOpenApp[] {
  const apps: FileOpenApp[] = [];
  const seen = new Set<string>();
  const seenNames = new Set<string>();
  const push = (app: FileOpenApp): void => {
    if (apps.length >= max || seenNames.has(app.name)) return;
    seenNames.add(app.name);
    apps.push(app);
  };
  for (const id of ids) {
    if (apps.length >= max) break;
    if (seen.has(id)) continue;
    seen.add(id);
    const entry = entries.get(id);
    if (entry !== undefined) {
      if (entry.hidden || entry.noDisplay || entry.terminal) continue;
      if (!execAcceptsFile(entry.exec)) continue;
      if (
        options.skipTryExec !== true &&
        entry.tryExec !== null &&
        resolveOnPath(entry.tryExec, env) === null
      ) {
        continue;
      }
      push({ path: entry.path, name: entry.name });
      continue;
    }
    const hostPath = options.hostPaths?.get(id);
    if (hostPath !== undefined) push({ path: hostPath, name: prettifyDesktopId(id) });
  }
  return apps;
}

function runCapture(program: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      program,
      args,
      { timeout: GIO_TIMEOUT_MS, maxBuffer: GIO_MAX_BUFFER },
      (error, stdout) => {
        resolve(error === null ? String(stdout) : null);
      },
    );
  });
}

export interface ListFileAppsOptions {
  platform?: NodeJS.Platform;
  runMac?: (script: string) => Promise<string>;
  /** Linux test seam: replaces the GIO process runner. */
  runLinux?: (program: string, args: string[]) => Promise<string | null>;
  /** Linux test seam: overrides the application directories (defaults to XDG). */
  desktopDirs?: readonly string[];
  /** Linux test seam: overrides the resolved `gio` binary. */
  gioPath?: string;
  /** Flatpak test seam: overrides the resolved `flatpak-spawn` binary. */
  flatpakSpawnPath?: string;
  /** Flatpak test seam: the host `gio` name run through `flatpak-spawn --host`. */
  hostGioPath?: string;
  env?: NodeJS.ProcessEnv;
}

interface LinuxGio {
  /** `gio` in this process (native Linux, or the Flatpak runtime). */
  local: ((args: string[]) => Promise<string | null>) | null;
  /** The host's `gio` through `flatpak-spawn --host` (Flatpak build only). */
  host: ((args: string[]) => Promise<string | null>) | null;
}

/**
 * GIO runners for this host. Inside the Flatpak sandbox the host's GIO knows
 * every registered app and the host's PATH; the sandbox's own GIO (when the
 * runtime ships it) is the one that can see the sandbox's view of the target.
 */
function linuxGio(options: ListFileAppsOptions, env: NodeJS.ProcessEnv): LinuxGio {
  const run = options.runLinux ?? runCapture;
  const localGio = options.gioPath ?? resolveOnPath('gio', env);
  const local = localGio === null ? null : (args: string[]) => run(localGio, args);
  if ((env.FLATPAK_ID ?? '').length === 0) return { local, host: null };
  const spawn = options.flatpakSpawnPath ?? resolveOnPath('flatpak-spawn', env) ?? 'flatpak-spawn';
  const hostGio = options.hostGioPath ?? 'gio';
  return { local, host: (args) => run(spawn, ['--host', hostGio, ...args]) };
}

/**
 * Resolves desktop ids the host GIO reported but this process cannot see (host
 * apps in the Flatpak sandbox) to absolute host `.desktop` paths — `gio
 * launch` takes a filename, never an id. `printenv` / `ls` read the host's
 * XDG directories without a shell; ids are matched against the listing, never
 * interpolated into a command line.
 */
async function resolveHostDesktopFiles(
  ids: readonly string[],
  options: ListFileAppsOptions,
  env: NodeJS.ProcessEnv,
): Promise<Map<string, string>> {
  const wanted = new Set(ids);
  const resolved = new Map<string, string>();
  if (wanted.size === 0) return resolved;
  const run = options.runLinux ?? runCapture;
  const spawn = options.flatpakSpawnPath ?? resolveOnPath('flatpak-spawn', env) ?? 'flatpak-spawn';
  const [homeOut, dirsOut] = await Promise.all([
    run(spawn, ['--host', 'printenv', 'HOME']),
    run(spawn, ['--host', 'printenv', 'XDG_DATA_DIRS']),
  ]);
  const home = (homeOut ?? '').trim();
  const dataDirsValue = (dirsOut ?? '').trim();
  const dataDirs = (dataDirsValue.length > 0 ? dataDirsValue : '/usr/local/share:/usr/share')
    .split(':')
    .filter((dir) => dir.startsWith('/'));
  const dirs = [
    ...(home.startsWith('/') ? [path.posix.join(home, '.local/share/applications')] : []),
    ...dataDirs.map((dir) => path.posix.join(dir, 'applications')),
    '/var/lib/flatpak/exports/share/applications',
    '/var/lib/snapd/desktop/applications',
  ];
  for (const dir of dirs) {
    const listing = await run(spawn, ['--host', 'ls', '-1', dir]);
    if (listing === null) continue;
    for (const line of listing.split('\n')) {
      const id = line.trim();
      if (id.length === 0 || !wanted.has(id) || resolved.has(id)) continue;
      resolved.set(id, path.posix.join(dir, id));
    }
  }
  return resolved;
}

/**
 * MIME type of the target via `gio info -a standard::content-type`. GIO is the
 * same glib2 tool that launches the app; its absence (minimal install) simply
 * keeps the Linux menu empty.
 */
async function linuxMimeType(
  run: (args: string[]) => Promise<string | null>,
  target: string,
): Promise<string | null> {
  const stdout = await run(['info', '-a', 'standard::content-type', target]);
  if (stdout === null) return null;
  const match = /^standard::content-type:\s*(\S+)\s*$/m.exec(stdout);
  const mime = match?.[1] ?? '';
  if (mime.length === 0 || mime === 'application/octet-stream') return null;
  return mime;
}

/**
 * 本机可以打开该文件的应用列表（macOS LaunchServices / Linux GIO 关联；
 * Windows 走系统选择器，不在此列）。失败一律降级为空列表——下拉菜单显示
 * 「没有找到应用」，不影响默认打开。
 */
export async function listFileApps(
  target: string,
  options: ListFileAppsOptions = {},
): Promise<FileOpenApp[]> {
  const platform = options.platform ?? process.platform;
  if (platform === 'darwin') {
    if (!isAbsoluteFilePath(target)) return [];
    try {
      const stdout = await (options.runMac ?? runOsaScript)(macAppListScript(target));
      return parseMacAppList(stdout);
    } catch {
      return [];
    }
  }
  if (platform === 'linux') {
    if (!isAbsoluteFilePath(target, platform)) return [];
    try {
      const env = options.env ?? process.env;
      const gio = linuxGio(options, env);
      // The sandbox's own GIO sees the real target; the host's is the fallback.
      const mimeRun = gio.local ?? gio.host;
      if (mimeRun === null) return [];
      const mime = await linuxMimeType(mimeRun, target);
      if (mime === null) return [];
      // Associations belong to the host inside the Flatpak sandbox.
      const listingRun = gio.host ?? gio.local;
      if (listingRun === null) return [];
      const listing = await listingRun(['mime', mime]);
      if (listing === null) return [];
      const ids = parseGioMimeApps(listing);
      if (ids.length === 0) return [];
      const entries = collectDesktopEntries(options.desktopDirs ?? xdgApplicationDirs(env));
      const hostPaths =
        gio.host !== null ? await resolveHostDesktopFiles(ids, options, env) : undefined;
      return linuxAppsForMimeIds(ids, entries, env, LINUX_APPS_MAX, {
        // The sandbox PATH is not the host PATH the associations were resolved
        // against; the host GIO already accepted them.
        skipTryExec: gio.host !== null,
        ...(hostPaths !== undefined ? { hostPaths } : {}),
      });
    } catch {
      return [];
    }
  }
  return [];
}

function assertReadableFile(target: string): void {
  try {
    if (statSync(target).isFile()) return;
  } catch {
    // Fall through to the same error.
  }
  throw new Error('file does not exist');
}

function assertAppPath(appPath: string, platform: NodeJS.Platform): void {
  if (!isAppBundlePath(appPath, platform)) throw new Error('invalid app');
  try {
    statSync(appPath);
  } catch {
    throw new Error('app does not exist');
  }
}

function runProgram(program: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(program, args, { timeout: 10_000 }, (error) => {
      if (error === null) resolve();
      else reject(error);
    });
  });
}

/**
 * Starts a GUI helper without waiting for it: the「打开方式」dialog stays open
 * until the user decides, so awaiting the process would block the IPC call for
 * as long as the dialog lives. The child is detached and unreferenced; only a
 * spawn failure rejects.
 */
function runDetached(program: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', (error) => reject(error));
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

/**
 * Windows 的路径里 System32 必须优先于 PATH（PATH 劫持不能换掉系统工具）。
 * SystemRoot 缺失时退回裸 `rundll32.exe`（由系统目录解析）。
 */
function windowsRundllPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot ?? env.windir ?? 'C:\\Windows';
  return path.win32.join(root, 'System32', 'rundll32.exe');
}

/**
 * 系统「打开方式」选择器（D95 文件卡扩展，Windows）：
 * `rundll32.exe shell32.dll,OpenAs_RunDLL <文件>` 就是资源管理器右键「打开
 * 方式」的同一张系统对话框——列出注册过该扩展名的应用，并允许用户浏览选择
 * 其他程序。渲染层不传应用路径，只传目标文件：能启动什么完全由系统对话框与
 * 用户决定，不存在「借 IPC 启动任意可执行文件」的面。
 *
 * macOS 的应用枚举走 LaunchServices（listFileApps）；Linux 不开放任意外部
 * 程序启动（下拉为空）。两处都没有选择器入口，因此这里只支持 Windows。
 */
export async function openWithPicker(
  target: string,
  options: {
    platform?: NodeJS.Platform;
    run?: (program: string, args: string[]) => Promise<void>;
  } = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') throw new Error('unsupported platform');
  if (!isAbsoluteFilePath(target, platform)) throw new Error('invalid path');
  assertReadableFile(target);
  await (options.run ?? runDetached)(windowsRundllPath(), ['shell32.dll,OpenAs_RunDLL', target]);
}

/**
 * 用指定应用打开文件。macOS 走 `open -a <bundle> -- <file>`（LaunchServices
 * 语义，与 Finder 右键「打开方式」一致）；Linux 走 `gio launch <desktop>
 * <file>`（启动器自己的 `Exec` 由 GIO 展开，文件作为独立参数，不经 shell；
 * `gio` 只接受 .desktop 文件名，不接受桌面 id；Flatpak 构建经
 * `flatpak-spawn --host` 交给宿主 GIO）；Windows 直接以文件路径作为应用参数。
 * 所有参数都经 `execFile` 数组传递。
 */
export async function openFileWithApp(
  target: string,
  appPath: string,
  options: {
    platform?: NodeJS.Platform;
    run?: (program: string, args: string[]) => Promise<void>;
    /** Linux test seam: overrides the resolved `gio` binary. */
    gioPath?: string;
    /** Flatpak test seam: overrides the resolved `flatpak-spawn` binary. */
    flatpakSpawnPath?: string;
    /** Flatpak test seam: the host `gio` name run through `flatpak-spawn --host`. */
    hostGioPath?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  if (!isAbsoluteFilePath(target) || !isAppBundlePath(appPath, platform)) {
    throw new Error('invalid path');
  }
  assertReadableFile(target);
  assertAppPath(appPath, platform);
  const run = options.run ?? runProgram;
  if (platform === 'darwin') {
    await run('/usr/bin/open', ['-a', appPath, '--', target]);
    return;
  }
  if (platform === 'linux') {
    const env = options.env ?? process.env;
    if ((env.FLATPAK_ID ?? '').length > 0) {
      const spawn =
        options.flatpakSpawnPath ?? resolveOnPath('flatpak-spawn', env) ?? 'flatpak-spawn';
      const gio = options.hostGioPath ?? 'gio';
      await run(spawn, ['--host', gio, 'launch', appPath, target]);
      return;
    }
    const gio = options.gioPath ?? resolveOnPath('gio', env);
    if (gio === null) throw new Error('gio is not available');
    await run(gio, ['launch', appPath, target]);
    return;
  }
  await run(appPath, [target]);
}
