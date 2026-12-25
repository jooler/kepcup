import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  AppError,
  powerInvokeInputSchema,
  type PowerHostActionResult,
  type PowerHostStatus,
  type PowerInvokeInput,
  type PowerInvokeOutput,
  type PowerPending,
} from '@kepcup/shared';
import {
  HelperClientError,
  createSocketHelperClient,
  type PowerHelperClient,
} from './helper-client.js';
import {
  buildInstallScript,
  buildUninstallScript,
  checkHelperSignature,
  defaultHelperPaths,
  PrivilegedScriptError,
  runPrivilegedScript,
  type HelperInstallPaths,
  type SignatureCheckResult,
} from './helper-install.js';
import {
  POWER_HELPER_BINARY_NAME,
  POWER_HELPER_SOCKET_PATH,
  helperPendingToPowerPending,
  type HelperRequest,
  type HelperResponse,
} from './protocol.js';
import type { CommandRunner } from './common.js';
import { LinuxPowerHost, type LinuxFileStat } from './linux-power.js';
import { WindowsPowerHost } from './windows-power.js';

/**
 * 电源控制的主进程宿主（docs/design/70-macos-power-helper.md）：
 * - 端口 B `powerControl.invoke` 的执行后端（core 的 `power` 工具）；
 * - 设置页 IPC（状态 / 安装 / 卸载 / 取消）的后端。
 *
 * 运行期只通过 Unix domain socket 与已安装的 root LaunchDaemon 通信：
 * **不弹任何系统授权框、不调用 osascript/sudo、不经过 shell**。helper 未安装或
 * 未运行时抛结构化错误，指引用户去设置安装（不静默失败，也不在关机时弹窗）。
 * 管理员授权只发生在设置页显式点击「安装 / 卸载」时。
 */

export interface PowerHostOptions {
  platform?: NodeJS.Platform;
  isPackaged?: boolean;
  resourcesPath?: string;
  appPath?: string;
  arch?: string;
  appExecutablePath?: string;
  allowedUid?: number;
  bundledHelperPath?: string | null;
  socketPath?: string;
  helperPaths?: Partial<HelperInstallPaths>;
  client?: PowerHelperClient;
  fileExists?: (target: string) => boolean;
  /** Linux：读取文件元数据（安装后校验规则文件 root:root 0644；测试注入）。 */
  statFile?: (target: string) => LinuxFileStat | null;
  checkSignature?: (helperPath: string) => SignatureCheckResult;
  /** helper 文件 sha256（测试注入；缺省读文件计算）。 */
  hashFile?: (helperPath: string) => string;
  runPrivileged?: (script: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  /** Windows / Linux 执行器：子进程命令运行器（全部参数数组、shell:false）。 */
  runCommand?: CommandRunner;
  /** Windows / Linux 执行器：时钟（测试注入）。 */
  now?: () => number;
  /** Linux polkit 规则目标用户名（缺省当前 OS 用户）。 */
  username?: string;
  /** Windows / Linux：当前 uid（缺省 process.getuid）。 */
  uid?: number;
  /** Windows 系统盘（缺省 C:\\Windows）。 */
  systemRoot?: string;
  shutdownExePath?: string;
  rundll32ExePath?: string;
  /** Linux：systemd-logind 命令与 polkit 检测路径（缺省按标准路径探测）。 */
  systemctlPath?: string;
  pkexecPath?: string;
  systemctlCandidates?: readonly string[];
  pkexecCandidates?: readonly string[];
  polkitRulePath?: string;
  polkitCheckPaths?: readonly string[];
  systemdRunDir?: string;
  /** Windows / Linux：延迟计划定时器（测试注入）。 */
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface PowerInstallPollOptions {
  attempts?: number;
  intervalMs?: number;
}

export interface PowerHost {
  readonly supported: boolean;
  status(): Promise<PowerHostStatus>;
  invoke(input: PowerInvokeInput): Promise<PowerInvokeOutput>;
  install(): Promise<PowerHostActionResult>;
  uninstall(): Promise<PowerHostActionResult>;
  cancelScheduled(): Promise<PowerHostActionResult>;
}

function resolveBundledHelperPath(
  options: PowerHostOptions,
  platform: NodeJS.Platform,
): string | null {
  if (platform !== 'darwin') return null;
  if (options.bundledHelperPath !== undefined) return options.bundledHelperPath;
  if (options.isPackaged === true) {
    const resourcesPath = options.resourcesPath ?? process.resourcesPath ?? '';
    return path.join(resourcesPath, 'power-helper', POWER_HELPER_BINARY_NAME);
  }
  const appPath = options.appPath ?? process.cwd();
  const arch = options.arch ?? process.arch;
  const archDir = arch === 'x64' ? 'x64' : 'arm64';
  return path.join(
    appPath,
    'resources',
    'power-helper',
    `darwin-${archDir}`,
    POWER_HELPER_BINARY_NAME,
  );
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class PowerHostImpl implements PowerHost {
  readonly #platform: NodeJS.Platform;
  readonly #isPackaged: boolean;
  readonly #allowedUid: number;
  readonly #socketPath: string;
  readonly #paths: HelperInstallPaths;
  readonly #bundledHelperPath: string | null;
  readonly #client: PowerHelperClient;
  readonly #fileExists: (target: string) => boolean;
  readonly #checkSignature: (helperPath: string) => SignatureCheckResult;
  readonly #hashFile: (helperPath: string) => string;
  readonly #runPrivileged: (script: string) => Promise<void>;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #appExecutablePath: string | undefined;

  constructor(options: PowerHostOptions) {
    this.#platform = options.platform ?? process.platform;
    this.#isPackaged = options.isPackaged ?? false;
    this.#allowedUid =
      options.allowedUid ?? (typeof process.getuid === 'function' ? process.getuid() : 0);
    if (!Number.isInteger(this.#allowedUid) || this.#allowedUid < 0) {
      throw new Error(`无效的 allowedUid：${String(this.#allowedUid)}`);
    }
    this.#paths = defaultHelperPaths({
      socketPath: options.socketPath ?? POWER_HELPER_SOCKET_PATH,
      ...options.helperPaths,
    });
    this.#socketPath = this.#paths.socketPath;
    this.#bundledHelperPath = resolveBundledHelperPath(options, this.#platform);
    this.#client = options.client ?? createSocketHelperClient(this.#socketPath);
    this.#fileExists = options.fileExists ?? ((target) => existsSync(target));
    this.#appExecutablePath = options.appExecutablePath;
    this.#checkSignature =
      options.checkSignature ??
      ((helperPath: string) =>
        checkHelperSignature(helperPath, {
          isPackaged: this.#isPackaged,
          appExecutablePath: this.#appExecutablePath ?? process.execPath,
        }));
    this.#hashFile =
      options.hashFile ??
      ((helperPath) => createHash('sha256').update(readFileSync(helperPath)).digest('hex'));
    this.#runPrivileged = options.runPrivileged ?? ((script) => runPrivilegedScript(script));
    this.#sleep = options.sleep ?? defaultSleep;
  }

  get supported(): boolean {
    return this.#platform === 'darwin';
  }

  #bundledAvailable(): boolean {
    return this.#bundledHelperPath !== null && this.#fileExists(this.#bundledHelperPath);
  }

  #installed(): boolean {
    return (
      this.#platform === 'darwin' &&
      this.#fileExists(this.#paths.installPath) &&
      this.#fileExists(this.#paths.plistPath)
    );
  }

  async status(): Promise<PowerHostStatus> {
    const base: PowerHostStatus = {
      platform: this.#platform,
      backend: 'macos-launchdaemon',
      supported: this.supported,
      available: false,
      installSupported: true,
      helperBundled: this.#bundledAvailable(),
      helperInstalled: this.#installed(),
      helperRunning: false,
      helperVersion: null,
      allowedUid: this.#allowedUid,
      socketPath: this.#socketPath,
      pending: null,
      error: null,
    };
    if (!this.supported) return base;
    if (!base.helperInstalled) return base;
    try {
      const response = await this.#client.request(
        { id: randomUUID(), action: 'status' },
        { socketPath: this.#socketPath, timeoutMs: 1500 },
      );
      if (!response.ok) {
        return {
          ...base,
          error: `电源 helper 状态查询被拒绝（${response.error.code}）：${response.error.message}`,
        };
      }
      const version = response.result.helperVersion;
      if (typeof version !== 'string' || version.length === 0) {
        return { ...base, error: '电源 helper 返回了无效状态（缺少版本）。' };
      }
      let pending: PowerPending | null;
      try {
        pending = helperPendingToPowerPending(response.result.pending ?? null);
      } catch (error) {
        return { ...base, error: `电源 helper 返回了无效状态：${errorMessage(error)}` };
      }
      return {
        ...base,
        available: true,
        helperRunning: true,
        helperVersion: version,
        pending,
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ...base, error: detail };
    }
  }

  async invoke(input: PowerInvokeInput): Promise<PowerInvokeOutput> {
    if (!this.supported) {
      throw new AppError(
        'POWER_UNSUPPORTED',
        '当前平台暂不支持电源操作（目前支持 macOS、Windows、Linux）。',
      );
    }
    const parsed = powerInvokeInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError(
        'POWER_INVALID_REQUEST',
        '电源请求无效：action 必须是 shutdown / restart / sleep / cancel，delaySeconds 必须是 0–3600 的整数。',
      );
    }
    const { action, delaySeconds } = parsed.data;
    if ((action === 'sleep' || action === 'cancel') && delaySeconds !== undefined) {
      throw new AppError('POWER_INVALID_REQUEST', `${action} 不支持 delaySeconds。`);
    }
    const request: HelperRequest = { id: randomUUID(), action };
    if (delaySeconds !== undefined) request.delaySeconds = delaySeconds;
    let response: HelperResponse;
    try {
      response = await this.#client.request(request, {
        socketPath: this.#socketPath,
        timeoutMs: action === 'sleep' ? 3000 : 5000,
      });
    } catch (error) {
      const detail = error instanceof HelperClientError ? error.message : errorMessage(error);
      throw new AppError(
        'POWER_HELPER_UNAVAILABLE',
        '电源 helper 未安装或未运行，无法执行电源操作。请让用户在 设置 › 电源控制 中点击「安装电源 helper」' +
          '（安装时需管理员授权一次；之后执行关机 / 重启 / 休眠不会弹出任何授权或确认框）。' +
          (detail.length > 0 ? `（${detail}）` : ''),
      );
    }
    if (!response.ok) {
      const { code, message } = response.error;
      if (code === 'ALREADY_PENDING') {
        throw new AppError(
          'POWER_ALREADY_PENDING',
          message || '已有待执行的关机 / 重启计划，请先取消。',
        );
      }
      if (code === 'INVALID_REQUEST' || code === 'UNSUPPORTED_ACTION') {
        throw new AppError('POWER_INVALID_REQUEST', message || '电源 helper 拒绝了无效请求。');
      }
      throw new AppError('POWER_HELPER_ERROR', message || '电源 helper 返回错误。');
    }
    const result = response.result;
    if (action === 'shutdown' || action === 'restart') {
      if (
        result.scheduled !== action ||
        typeof result.delaySeconds !== 'number' ||
        typeof result.executeAt !== 'number'
      ) {
        throw new AppError('POWER_HELPER_ERROR', '电源 helper 返回了无效的调度结果。');
      }
      let pending: PowerPending | null;
      try {
        pending = helperPendingToPowerPending(result.pending ?? null);
      } catch (error) {
        throw new AppError(
          'POWER_HELPER_ERROR',
          `电源 helper 返回了无效计划：${errorMessage(error)}`,
        );
      }
      return {
        action,
        scheduled: true,
        delaySeconds: result.delaySeconds,
        executeAt: result.executeAt,
        pending,
      };
    }
    if (action === 'sleep') {
      if (result.scheduled !== 'sleep' || typeof result.executeAt !== 'number') {
        throw new AppError('POWER_HELPER_ERROR', '电源 helper 返回了无效的休眠结果。');
      }
      return {
        action,
        scheduled: true,
        delaySeconds: 0,
        executeAt: result.executeAt,
        pending: helperPendingToPowerPending(result.pending ?? null),
      };
    }
    // cancel
    if (typeof result.cancelled !== 'boolean') {
      throw new AppError('POWER_HELPER_ERROR', '电源 helper 返回了无效的取消结果。');
    }
    return { action, cancelled: result.cancelled, pending: null };
  }

  async #waitForHelperRunning(
    poll: PowerInstallPollOptions = {},
  ): Promise<{ running: boolean; status: PowerHostStatus }> {
    const attempts = poll.attempts ?? 15;
    const intervalMs = poll.intervalMs ?? 150;
    let last = await this.status();
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (last.helperRunning) return { running: true, status: last };
      if (attempt < attempts - 1) {
        await this.#sleep(intervalMs);
        last = await this.status();
      }
    }
    return { running: last.helperRunning, status: last };
  }

  async #resultFailure(code: string, message: string): Promise<PowerHostActionResult> {
    return { ok: false, status: await this.status(), error: { code, message } };
  }

  async install(): Promise<PowerHostActionResult> {
    if (!this.supported) {
      return this.#resultFailure(
        'POWER_UNSUPPORTED',
        '当前平台暂不支持电源 helper（目前支持 macOS、Windows、Linux）。',
      );
    }
    const sourcePath = this.#bundledHelperPath;
    if (sourcePath === null || !this.#fileExists(sourcePath)) {
      return this.#resultFailure(
        'POWER_HELPER_MISSING',
        '当前应用构建缺少电源 helper 可执行文件（请重新构建应用）。',
      );
    }
    const signature = this.#checkSignature(sourcePath);
    if (!signature.ok) {
      return this.#resultFailure('POWER_HELPER_SIGNATURE_INVALID', signature.reason);
    }
    let expectedSha256: string;
    try {
      expectedSha256 = this.#hashFile(sourcePath);
    } catch (error) {
      return this.#resultFailure(
        'POWER_INSTALL_FAILED',
        `无法读取电源 helper：${errorMessage(error)}`,
      );
    }
    let script: string;
    try {
      script = buildInstallScript({
        sourcePath,
        allowedUid: this.#allowedUid,
        expectedSha256,
        paths: this.#paths,
      });
    } catch (error) {
      return this.#resultFailure(
        'POWER_INSTALL_FAILED',
        `生成安装脚本失败：${errorMessage(error)}`,
      );
    }
    try {
      await this.#runPrivileged(script);
    } catch (error) {
      if (error instanceof PrivilegedScriptError && error.kind === 'cancelled') {
        return this.#resultFailure(
          'POWER_INSTALL_CANCELLED',
          '已取消管理员授权，电源 helper 未安装。',
        );
      }
      return this.#resultFailure(
        'POWER_INSTALL_FAILED',
        `安装电源 helper 失败：${errorMessage(error)}`,
      );
    }
    const { running, status } = await this.#waitForHelperRunning();
    if (!running) {
      return {
        ok: false,
        status,
        error: {
          code: 'POWER_HELPER_NOT_RUNNING',
          message: '电源 helper 已安装但未能在预期时间内启动；可刷新状态重试或查看系统日志。',
        },
      };
    }
    return { ok: true, status, error: null };
  }

  async uninstall(): Promise<PowerHostActionResult> {
    if (!this.supported) {
      return this.#resultFailure(
        'POWER_UNSUPPORTED',
        '当前平台暂不支持电源 helper（目前支持 macOS、Windows、Linux）。',
      );
    }
    let script: string;
    try {
      script = buildUninstallScript({ paths: this.#paths });
    } catch (error) {
      return this.#resultFailure(
        'POWER_UNINSTALL_FAILED',
        `生成卸载脚本失败：${errorMessage(error)}`,
      );
    }
    try {
      await this.#runPrivileged(script);
    } catch (error) {
      if (error instanceof PrivilegedScriptError && error.kind === 'cancelled') {
        return this.#resultFailure(
          'POWER_UNINSTALL_CANCELLED',
          '已取消管理员授权，电源 helper 保留。',
        );
      }
      return this.#resultFailure(
        'POWER_UNINSTALL_FAILED',
        `卸载电源 helper 失败：${errorMessage(error)}`,
      );
    }
    const status = await this.status();
    return { ok: true, status, error: null };
  }

  async cancelScheduled(): Promise<PowerHostActionResult> {
    try {
      await this.invoke({ action: 'cancel' });
      return { ok: true, status: await this.status(), error: null };
    } catch (error) {
      const code = error instanceof AppError ? error.code : 'POWER_CANCEL_FAILED';
      const message = errorMessage(error);
      return { ok: false, status: await this.status(), error: { code, message } };
    }
  }
}

class UnsupportedPowerHost implements PowerHost {
  readonly #platform: NodeJS.Platform;
  readonly #allowedUid: number;

  constructor(platform: NodeJS.Platform, allowedUid: number) {
    this.#platform = platform;
    this.#allowedUid = allowedUid;
  }

  get supported(): boolean {
    return false;
  }

  async status(): Promise<PowerHostStatus> {
    return {
      platform: this.#platform,
      backend: null,
      supported: false,
      available: false,
      installSupported: false,
      helperBundled: false,
      helperInstalled: false,
      helperRunning: false,
      helperVersion: null,
      allowedUid: this.#allowedUid,
      socketPath: '',
      pending: null,
      error: null,
    };
  }

  async invoke(_input: PowerInvokeInput): Promise<PowerInvokeOutput> {
    throw new AppError(
      'POWER_UNSUPPORTED',
      '当前平台暂不支持电源操作（目前支持 macOS、Windows、Linux）。',
    );
  }

  async install(): Promise<PowerHostActionResult> {
    return {
      ok: false,
      status: await this.status(),
      error: {
        code: 'POWER_UNSUPPORTED',
        message: '当前平台暂不支持电源控制（目前支持 macOS、Windows、Linux）。',
      },
    };
  }

  async uninstall(): Promise<PowerHostActionResult> {
    return {
      ok: false,
      status: await this.status(),
      error: {
        code: 'POWER_UNSUPPORTED',
        message: '当前平台暂不支持电源控制（目前支持 macOS、Windows、Linux）。',
      },
    };
  }

  async cancelScheduled(): Promise<PowerHostActionResult> {
    return this.install();
  }
}

export function createPowerHost(options: PowerHostOptions = {}): PowerHost {
  const platform = options.platform ?? process.platform;
  if (platform === 'darwin') return new PowerHostImpl(options);
  const allowedUid =
    options.uid ??
    options.allowedUid ??
    (typeof process.getuid === 'function' ? process.getuid() : 0);
  if (platform === 'win32') {
    return new WindowsPowerHost({
      fileExists: options.fileExists,
      runCommand: options.runCommand,
      now: options.now,
      systemRoot: options.systemRoot,
      shutdownExePath: options.shutdownExePath,
      rundll32ExePath: options.rundll32ExePath,
      uid: allowedUid,
      setTimer: options.setTimer,
      clearTimer: options.clearTimer,
    });
  }
  if (platform === 'linux') {
    return new LinuxPowerHost({
      fileExists: options.fileExists,
      statFile: options.statFile,
      runCommand: options.runCommand,
      now: options.now,
      username: options.username,
      uid: allowedUid,
      systemctlPath: options.systemctlPath,
      pkexecPath: options.pkexecPath,
      systemctlCandidates: options.systemctlCandidates,
      pkexecCandidates: options.pkexecCandidates,
      polkitRulePath: options.polkitRulePath,
      polkitCheckPaths: options.polkitCheckPaths,
      systemdRunDir: options.systemdRunDir,
      runPrivileged: options.runPrivileged,
      setTimer: options.setTimer,
      clearTimer: options.clearTimer,
    });
  }
  return new UnsupportedPowerHost(platform, allowedUid);
}
