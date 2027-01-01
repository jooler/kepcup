import { accessSync, constants, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { hostPathWithCommonDirs } from '../infra/paths.js';

/**
 * 系统 / 自定义运行时（Node / Python / uv）的探测与解析（「插件需要 node」根因修复）。
 *
 * GUI 进程从 launchd / 桌面会话继承的 PATH 极简，看不到 nvm / fnm / volta / asdf /
 * mise / nodenv / Homebrew keg-only 安装的运行时。本模块在原有 PATH + 常见目录之外
 * 追加版本管理器目录，并在静态扫描找不到时兜底探测一次登录 shell 的 PATH（带缓存，
 * `environment.recheck` 时失效重算）。候选必须存在、realpath 后是普通文件且可执行。
 */

export type RuntimeItem = 'node' | 'python' | 'uv';

export const RUNTIME_ITEMS: readonly RuntimeItem[] = ['node', 'python', 'uv'];

export type RuntimeSource = 'custom' | 'managed' | 'system';

export interface ResolvedRuntime {
  /** 绝对可执行文件路径。 */
  command: string;
  /** 受管工具链行带来的版本；系统 / 自定义探测未知时为 null。 */
  version: string | null;
  source: RuntimeSource;
}

const EXE_NAMES: Record<RuntimeItem, readonly string[]> = {
  node: ['node'],
  python: ['python3', 'python'],
  uv: ['uv'],
};

/** 自定义 Node 路径的可执行文件名白名单（大小写不敏感；忽略路径本身）。 */
const NODE_EXE_NAMES: ReadonlySet<string> = new Set(['node', 'nodejs', 'node.exe', 'nodejs.exe']);

/** 候选文件名是否是 Node 可执行文件（只校验「是不是 node」，不校验版本）。 */
export function isNodeExecutableName(candidate: string): boolean {
  // 同时按 / 与 \\ 切最后一段：Windows 路径在 POSIX 宿主上测试时 basename 不切反斜杠。
  const base = candidate.slice(
    Math.max(candidate.lastIndexOf('/'), candidate.lastIndexOf('\\')) + 1,
  );
  return NODE_EXE_NAMES.has(base.toLowerCase());
}

/** 是否存在且是（realpath 后的）可执行普通文件；目录、不可执行文件、坏软链一律跳过。 */
export function isExecutableFile(candidate: string): boolean {
  try {
    const real = realpathSync(candidate);
    if (!statSync(real).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 用户填写的自定义 Node.js 可执行文件路径是否可用：必须是绝对路径、文件名为 Node 可执行
 * 文件（node / nodejs / *.exe）、存在且可执行。只验「是可执行文件」不够——`/usr/bin/python3`、
 * `/bin/ls` 也是可执行文件，会被当成 node 用。
 * 返回解析后的绝对路径；无效返回 null（调用方回退自动检测，不阻断）。
 */
export function resolveCustomExecutable(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || !path.isAbsolute(trimmed)) return null;
  if (!isNodeExecutableName(trimmed)) return null;
  return isExecutableFile(trimmed) ? path.resolve(trimmed) : null;
}

function versionedBinDirs(
  parent: string,
  suffix: readonly string[],
  prefer?: string | null,
): string[] {
  let entries: string[];
  try {
    entries = readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  // 版本降序（数值比较：v22 > v18、v9 > v10 不会反）。
  entries.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  // 有「默认别名」指向的版本时排到最前，与用户在终端里用的版本一致。
  if (prefer !== undefined && prefer !== null && prefer.length > 0) {
    const preferred = entries.find((name) => name === prefer || name.startsWith(`${prefer}.`));
    if (preferred !== undefined) {
      entries = [preferred, ...entries.filter((name) => name !== preferred)];
    }
  }
  return entries.map((name) => path.join(parent, name, ...suffix));
}

/** nvm 的 `default` 别名（`~/.nvm/alias/default`）指向的版本前缀（`v22` / `v22.11.0`）。 */
function nvmDefaultVersion(home: string): string | null {
  let raw: string;
  try {
    raw = readFileSync(path.join(home, '.nvm', 'alias', 'default'), 'utf8').trim();
  } catch {
    return null;
  }
  const match = /^v?(\d+(?:\.\d+)*)$/.exec(raw);
  return match === null || match[1] === undefined ? null : `v${match[1]}`;
}

/** Homebrew `opt/node*` 目录排序：无版本的 `node`（最新）在前，`node@N` 按 N 降序。 */
function sortHomebrewNodeNames(entries: readonly string[]): string[] {
  return [...entries].sort((a, b) => {
    if (a === 'node') return b === 'node' ? 0 : -1;
    if (b === 'node') return 1;
    return b.localeCompare(a, 'en', { numeric: true });
  });
}

function homebrewNodeDirs(optDir = '/opt/homebrew/opt'): string[] {
  let entries: string[];
  try {
    entries = readdirSync(optDir, { withFileTypes: true })
      .filter((entry) => entry.name.startsWith('node'))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  return sortHomebrewNodeNames(entries).map((name) => path.join(optDir, name, 'bin'));
}

/**
 * 版本管理器 / 用户本地的运行时落位（按优先级顺序，仅 POSIX 平台）。
 * 每个目录都交给候选校验过滤，不存在的目录不会命中。
 */
export function runtimeExtraDirs(
  options: { platform?: string; homeDir?: string; homebrewOptDir?: string } = {},
): string[] {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') return [];
  const home = options.homeDir ?? os.homedir();
  const dirs: string[] = [];
  const push = (dir: string): void => {
    if (!dirs.includes(dir)) dirs.push(dir);
  };
  push(path.join(home, '.local', 'bin'));
  push(path.join(home, 'bin'));
  // nvm：default 别名指向的版本优先，其余按版本降序（fnm 别名位置随版本而异，仍取最高版本）。
  for (const dir of versionedBinDirs(
    path.join(home, '.nvm', 'versions', 'node'),
    ['bin'],
    nvmDefaultVersion(home),
  ))
    push(dir);
  // fnm：macOS 在 Application Support，Linux 在 ~/.local/share
  for (const dir of versionedBinDirs(
    path.join(home, 'Library', 'Application Support', 'fnm', 'node-versions'),
    ['installation', 'bin'],
  ))
    push(dir);
  for (const dir of versionedBinDirs(path.join(home, '.local', 'share', 'fnm', 'node-versions'), [
    'installation',
    'bin',
  ]))
    push(dir);
  push(path.join(home, '.volta', 'bin'));
  push(path.join(home, '.asdf', 'shims'));
  push(path.join(home, '.local', 'share', 'mise', 'shims'));
  for (const dir of versionedBinDirs(path.join(home, '.nodenv', 'versions'), ['bin'])) push(dir);
  if (platform === 'darwin') {
    for (const dir of homebrewNodeDirs(options.homebrewOptDir)) push(dir);
  }
  return dirs;
}

export interface SystemRuntimeOptions {
  platform?: string;
  /** 显式 PATH；缺省 = hostPathWithCommonDirs(env)。 */
  path?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * 版本管理器扫描用的 HOME。缺省：显式传了 `path` 时跳过（保持 PATH-only 语义），
   * 否则用 os.homedir()；传 null 强制跳过。
   */
  homeDir?: string | null;
}

/**
 * 系统（非受管）运行时的同步探测：按 PATH + 常见目录 + 版本管理器目录找运行时。
 * 兼容原有语义：显式传 `path` 且不传 `homeDir` 时只扫描该 PATH（不追加版本管理器目录）。
 * 版本未知返回 null（兼容检查把缺席的版本视为「不阻断」）。
 */
export function systemRuntimeResolution(
  kind: RuntimeItem,
  options: SystemRuntimeOptions = {},
): { command: string; version: null } | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const delimiter = platform === 'win32' ? ';' : ':';
  const dirs = (options.path ?? hostPathWithCommonDirs(env))
    .split(delimiter)
    .map((entry) => entry.trim().replaceAll('"', ''))
    .filter((entry) => entry.length > 0);
  if (platform === 'win32') {
    // nodejs.org 安装器与 nvm-windows 的默认落位（PATH 快照过期时的兜底）。
    for (const key of ['ProgramFiles', 'ProgramFiles(x86)']) {
      const base = env[key];
      if (base !== undefined && base.length > 0) dirs.push(path.join(base, 'nodejs'));
    }
  }
  const scanExtra =
    options.homeDir !== null && (options.homeDir !== undefined || options.path === undefined);
  if (scanExtra) {
    dirs.push(
      ...runtimeExtraDirs({
        platform,
        ...(typeof options.homeDir === 'string' ? { homeDir: options.homeDir } : {}),
      }),
    );
  }
  const suffix = platform === 'win32' ? '.exe' : '';
  for (const dir of dirs) {
    // 仅按路径段匹配段首/独立段，不误伤名字里恰好含 windowsapps 的普通目录。
    if (platform === 'win32' && /[\\/]WindowsApps([\\/]|$)/i.test(dir)) continue;
    for (const name of EXE_NAMES[kind]) {
      const candidate = path.join(dir, `${name}${suffix}`);
      if (isExecutableFile(candidate)) return { command: path.resolve(candidate), version: null };
    }
  }
  return null;
}

const LOGIN_SHELL_MARKER_START = '__KEPCUP_PATH__';
const LOGIN_SHELL_MARKER_END = '__END__';
const LOGIN_SHELL_SCRIPT = `printf "\\n${LOGIN_SHELL_MARKER_START}%s${LOGIN_SHELL_MARKER_END}" "$PATH"`;

/** 从登录 shell 输出里提取 PATH（容忍启动横幅 / rc 文件输出）。 */
export function parseLoginShellPath(output: string): string | null {
  const match = new RegExp(`${LOGIN_SHELL_MARKER_START}([\\s\\S]*?)${LOGIN_SHELL_MARKER_END}`).exec(
    output,
  );
  if (match === null) return null;
  const value = match[1]!.trim();
  return value.length > 0 ? value : null;
}

export type LoginShellRunner = (
  shell: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<string | null>;

/**
 * 默认执行器：spawn 登录 shell，stdin 关闭、stderr 忽略，超时 / 提前结束时杀掉**整个进程组**
 * 并返回 null。POSIX 下 detached 让 shell 自成进程组，rc 里派生的慢命令（nvm 初始化、npm 等）
 * 随组一起被 SIGKILL——只杀 shell 主进程会留下孤儿进程继续跑。
 */
const spawnLoginShell: LoginShellRunner = (shell, args, options) =>
  new Promise((resolve) => {
    let child: ReturnType<typeof spawn> | null = null;
    const detached = process.platform !== 'win32';
    try {
      child = spawn(shell, [...args], {
        env: options.env,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        ...(detached ? { detached: true } : {}),
      });
    } catch {
      resolve(null);
      return;
    }
    const killTree = (): void => {
      if (child === null) return;
      const pid = child.pid;
      if (detached && pid !== undefined && pid > 0) {
        try {
          process.kill(-pid, 'SIGKILL');
          return;
        } catch {
          // 进程组已不存在（或不可杀）：退回只杀主进程
        }
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // 进程已退出
      }
    };
    let output = '';
    let settled = false;
    const timeoutRef: { handle: ReturnType<typeof setTimeout> | undefined } = { handle: undefined };
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      if (timeoutRef.handle !== undefined) clearTimeout(timeoutRef.handle);
      killTree();
      resolve(value);
    };
    timeoutRef.handle = setTimeout(() => finish(null), options.timeoutMs);
    timeoutRef.handle.unref?.();
    child.stdout?.on('data', (chunk: unknown) => {
      output += String(chunk);
      // 防御恶意 / 异常的 rc 输出把内存打爆
      if (output.length > 256 * 1024) finish(null);
    });
    child.on('error', () => finish(null));
    child.on('close', () => finish(output));
  });

export interface LoginShellPathProbeOptions {
  platform?: string;
  env?: NodeJS.ProcessEnv;
  /** 默认 5000ms（3–5s 区间内取上限）。 */
  timeoutMs?: number;
  /** 测试可注入：替代真实 spawn。 */
  runShell?: LoginShellRunner;
}

/**
 * 登录 shell PATH 探测（内存缓存）：静态扫描找不到运行时时兜底取一次 `$SHELL -ilc` 的 PATH。
 * 任何失败 / 超时都静默按 null 缓存，不抛错；`invalidate()` 后重新计算。
 */
export class LoginShellPathProbe {
  readonly #platform: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #timeoutMs: number;
  readonly #runShell: LoginShellRunner;
  #cached: string | null | undefined;
  #pending: Promise<string | null> | null = null;
  /** 代际计数：invalidate() 递增，晚到的旧探测结果不得写回缓存（见 get()）。 */
  #generation = 0;

  constructor(options: LoginShellPathProbeOptions = {}) {
    this.#platform = options.platform ?? process.platform;
    this.#env = options.env ?? process.env;
    this.#timeoutMs = options.timeoutMs ?? 5000;
    this.#runShell = options.runShell ?? spawnLoginShell;
  }

  invalidate(): void {
    this.#generation += 1;
    this.#cached = undefined;
    this.#pending = null;
  }

  async get(): Promise<string | null> {
    if (this.#cached !== undefined) return this.#cached;
    if (this.#pending === null) {
      const generation = this.#generation;
      const pending: Promise<string | null> = this.#probe()
        .then((value) => {
          // invalidate() 之后才返回的旧探测不写缓存（新探测可能已在途）。
          if (this.#generation === generation) this.#cached = value;
          return value;
        })
        .finally(() => {
          if (this.#pending === pending) this.#pending = null;
        });
      this.#pending = pending;
    }
    return this.#pending;
  }

  async #probe(): Promise<string | null> {
    // 只支持 POSIX 语法的 shell（sh / bash / zsh）；fish 等 `$PATH` 语义不同的 shell 解析
    // 不出标记 → 返回 null（静默回退到静态扫描结果，不报错）。
    if (this.#platform === 'win32') return null;
    const shell = this.#env.SHELL?.trim() || (this.#platform === 'darwin' ? '/bin/zsh' : '/bin/sh');
    const env: NodeJS.ProcessEnv = { ...process.env, ...this.#env };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), this.#timeoutMs);
        timer.unref?.();
      });
      const output = await Promise.race([
        this.#runShell(shell, ['-ilc', LOGIN_SHELL_SCRIPT], {
          env,
          timeoutMs: this.#timeoutMs,
        }),
        timeout,
      ]);
      return output === null ? null : parseLoginShellPath(output);
    } catch {
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

/**
 * 系统运行时解析：先静态扫描（含版本管理器目录），找不到再兜底登录 shell PATH。
 * 用于 `EnvManager.resolveRuntime`；`os.homedir()` 与登录 shell 探测均走缓存 / 可注入。
 */
export async function resolveSystemRuntime(
  kind: RuntimeItem,
  options: SystemRuntimeOptions & {
    shellProbe?: Pick<LoginShellPathProbe, 'get'> | null;
  } = {},
): Promise<ResolvedRuntime | null> {
  const direct = systemRuntimeResolution(kind, options);
  if (direct !== null) return { ...direct, source: 'system' };
  const platform = options.platform ?? process.platform;
  if (platform === 'win32' || options.shellProbe === undefined || options.shellProbe === null) {
    return null;
  }
  const shellPath = await options.shellProbe.get();
  if (shellPath === null) return null;
  const fromShell = systemRuntimeResolution(kind, { platform, path: shellPath, homeDir: null });
  return fromShell === null ? null : { ...fromShell, source: 'system' };
}

const VERSION_PROBE_TIMEOUT_MS = 3000;
const VERSION_OUTPUT_MAX_CHARS = 16 * 1024;

/**
 * `--version` 首行（用于环境页展示；失败 / 超时返回 null）。
 * 异步 spawn，不阻塞 core 事件循环（同步 spawnSync 在 environment.list / recheck 的 RPC
 * 路径上最坏要占 3s × 3 个运行时）。超时按进程组杀（同 spawnLoginShell）。
 */
export function probeRuntimeVersion(command: string): Promise<string | null> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn> | null = null;
    let settled = false;
    let stdout = '';
    const detached = process.platform !== 'win32';
    const done = (value: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const pid = child?.pid;
      if (detached && pid !== undefined && pid > 0) {
        try {
          process.kill(-pid, 'SIGKILL');
          resolve(value);
          return;
        } catch {
          // 进程组已退出：退回 child.kill
        }
      }
      try {
        child?.kill('SIGKILL');
      } catch {
        // 进程已退出
      }
      resolve(value);
    };
    const timer = setTimeout(() => done(null), VERSION_PROBE_TIMEOUT_MS);
    timer.unref?.();
    try {
      child = spawn(command, ['--version'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        ...(detached ? { detached: true } : {}),
      });
    } catch {
      done(null);
      return;
    }
    child.stdout?.on('data', (chunk: unknown) => {
      stdout += String(chunk);
      if (stdout.length > VERSION_OUTPUT_MAX_CHARS) done(null);
    });
    child.on('error', () => done(null));
    child.on('close', (code) => {
      if (code !== 0) {
        done(null);
        return;
      }
      const line = stdout
        .split(/\r?\n/)
        .map((part) => part.trim())
        .find((part) => part.length > 0);
      done(line === undefined ? null : line.slice(0, 120));
    });
  });
}
