import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';

/**
 * 「用其他应用打开」的宿主能力（D95 文件卡扩展）：文件列表右侧的打开按钮
 * 默认交给系统默认程序（`shell.openPath`），下拉菜单列出本机已安装、且能
 * 打开该文件的桌面应用。
 *
 * 枚举走 macOS 的 LaunchServices（`NSWorkspace.URLsForApplicationsToOpenURL`，
 * 由 JXA 调 ObjC 桥执行）——这正是 Finder「打开方式」菜单的数据源；Windows /
 * Linux 暂不枚举（返回空列表，UI 只保留默认打开），避免解析注册表 / 桌面
 * 文件带来的误报。启动应用用 `execFile`（参数数组，不经 shell），渲染层传来的
 * 路径按不信任输入校验：目标必须是绝对路径，应用必须是 .app / .exe 且真实
 * 存在，并且必须出现在刚才为该文件枚举出的白名单里（OpenWithAllowlist）。
 * Linux 不接受「打开方式」启动——下拉为空，也不开放任意可执行文件执行。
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

/** The chosen application must look like an app bundle / executable. */
export function isAppBundlePath(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): value is string {
  if (!isAbsoluteFilePath(value, platform)) return false;
  if (platform === 'darwin') return value.toLowerCase().endsWith('.app');
  // Windows：只认 .exe（execFile 不能直接跑 .bat/.cmd，且不引入 shell）。
  if (platform === 'win32') return /\.exe$/i.test(value);
  // Linux 目前不枚举应用（下拉为空），不开放任意可执行文件启动。
  return false;
}

const OPEN_WITH_ALLOW_TTL_MS = 5 * 60 * 1000;
const OPEN_WITH_ALLOW_MAX = 64;

/**
 * 「打开方式」的服务端白名单：`shell:openWithApp` 只接受刚刚由
 * `shell:listFileApps` 为该目标枚举出来的应用。渲染层即使被攻破，也不能
 * 借这个 IPC 启动任意本地可执行文件（Windows / Linux 的下拉为空时更无从
 * 启动）。按目标路径 + TTL + LRU 上限保存。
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

/** Parses the JXA stdout; malformed / duplicate entries are dropped. */
export function parseMacAppList(stdout: string): FileOpenApp[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const apps: FileOpenApp[] = [];
  for (const item of parsed) {
    if (item === null || typeof item !== 'object') continue;
    const record = item as { path?: unknown; name?: unknown };
    if (!isAppBundlePath(record.path, 'darwin')) continue;
    if (seen.has(record.path)) continue;
    seen.add(record.path);
    const rawName = record.name;
    const name =
      typeof rawName === 'string' && rawName.trim().length > 0
        ? rawName.trim()
        : path.basename(record.path, '.app');
    apps.push({ path: record.path, name });
  }
  return apps;
}

function runOsaScript(script: string): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', script],
      { timeout: OSA_TIMEOUT_MS, maxBuffer: OSA_MAX_BUFFER },
      (error, stdout) => {
        resolve(error === null ? String(stdout) : '');
      },
    );
  });
}

/**
 * 本机可以打开该文件的应用列表（macOS 走 LaunchServices；其他平台返回空）。
 * 失败一律降级为空列表——下拉菜单显示「没有找到应用」，不影响默认打开。
 */
export async function listFileApps(
  target: string,
  options: {
    platform?: NodeJS.Platform;
    runMac?: (script: string) => Promise<string>;
  } = {},
): Promise<FileOpenApp[]> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return [];
  if (!isAbsoluteFilePath(target)) return [];
  try {
    const stdout = await (options.runMac ?? runOsaScript)(macAppListScript(target));
    return parseMacAppList(stdout);
  } catch {
    return [];
  }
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
 * 用指定应用打开文件。macOS 走 `open -a <bundle> -- <file>`（LaunchServices
 * 语义，与 Finder 右键「打开方式」一致）；Windows / Linux 直接以文件路径作为
 * 应用参数。所有参数都经 `execFile` 数组传递，不经 shell 解释。
 */
export async function openFileWithApp(
  target: string,
  appPath: string,
  options: {
    platform?: NodeJS.Platform;
    run?: (program: string, args: string[]) => Promise<void>;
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
  await run(appPath, [target]);
}
