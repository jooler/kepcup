import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  AppError,
  POWER_DELAY_DEFAULT_SECONDS,
  type PowerHostActionResult,
  type PowerHostStatus,
  type PowerInvokeInput,
  type PowerInvokeOutput,
} from '@kepcup/shared';
import {
  commandFailureDetail,
  defaultCommandRunner,
  errorMessage,
  validatePowerInvokeInput,
  type CommandResult,
  type CommandRunner,
} from './common.js';
import type { PowerHost } from './power-host.js';

/**
 * Windows 电源执行器（docs/design/70-macos-power-helper.md §9）。
 *
 * - 只用系统自带 `System32\shutdown.exe` 与 `System32\rundll32.exe`（固定绝对路径 +
 *   参数数组，shell:false），普通用户权限即可执行，不需要管理员权限、不触发 UAC
 *   或任何确认框（无人值守）。
 * - shutdown / restart：`shutdown.exe /s /f /t <delay>` / `/r /f /t <delay>`；延迟由
 *   Windows 自身计时，延迟窗口内 `shutdown.exe /a` 可取消。
 * - sleep：`rundll32.exe powrprof.dll,SetSuspendState 0,1,0`（普通用户可用、无窗口；
 *   若系统启用了休眠/混合睡眠，Windows 可能进入休眠而不是睡眠——系统既定行为）。
 * - cancel：调用 `shutdown.exe /a`；退出码 1116（当前无关机计划）返回 cancelled:false，
 *   1115/1190 等「关机已在进行 / 已调度无法取消」返回结构化 `POWER_NOT_CANCELLABLE`。
 * - 延迟计划状态只保存在本进程内存（与 macOS helper 同样不跨重启持久化）；延迟到期
 *   后 Windows 自主执行，本进程只清理待执行标记。
 */

export interface WindowsPowerHostOptions {
  fileExists?: (target: string) => boolean;
  runCommand?: CommandRunner;
  now?: () => number;
  systemRoot?: string;
  shutdownExePath?: string;
  rundll32ExePath?: string;
  uid?: number;
  /** 延迟计划定时器（测试可注入；缺省全局 setTimeout）。 */
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

interface PendingPlan {
  token: number;
  action: 'shutdown' | 'restart';
  executeAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const WINDOWS_NO_SHUTDOWN_IN_PROGRESS = 1116;
const WINDOWS_SHUTDOWN_IN_PROGRESS_CODES = new Set([1115, 1190]);
const COMMAND_TIMEOUT_MS = 8000;

export class WindowsPowerHost implements PowerHost {
  readonly #fileExists: (target: string) => boolean;
  readonly #runCommand: CommandRunner;
  readonly #now: () => number;
  readonly #shutdownExePath: string;
  readonly #rundll32ExePath: string;
  readonly #uid: number;
  readonly #setTimer: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly #clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  #pending: PendingPlan | null = null;
  #nextToken = 1;
  #lastError: string | null = null;

  constructor(options: WindowsPowerHostOptions = {}) {
    this.#fileExists = options.fileExists ?? ((target) => existsSync(target));
    this.#runCommand = options.runCommand ?? defaultCommandRunner;
    this.#now = options.now ?? (() => Date.now());
    const systemRoot = options.systemRoot ?? 'C:\\Windows';
    this.#shutdownExePath =
      options.shutdownExePath ?? path.win32.join(systemRoot, 'System32', 'shutdown.exe');
    this.#rundll32ExePath =
      options.rundll32ExePath ?? path.win32.join(systemRoot, 'System32', 'rundll32.exe');
    this.#uid = options.uid ?? 0;
    this.#setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.#clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  get supported(): boolean {
    return true;
  }

  #availabilityError(): string | null {
    const missing: string[] = [];
    if (!this.#fileExists(this.#shutdownExePath)) missing.push(this.#shutdownExePath);
    if (!this.#fileExists(this.#rundll32ExePath)) missing.push(this.#rundll32ExePath);
    if (missing.length === 0) return null;
    return `未找到 Windows 系统关机命令：${missing.join('、')}`;
  }

  #clearPending(): void {
    if (this.#pending !== null && this.#pending.timer !== null) {
      this.#clearTimer(this.#pending.timer);
    }
    this.#pending = null;
  }

  #pruneExpired(): void {
    if (this.#pending !== null && this.#now() >= this.#pending.executeAt) {
      this.#clearPending();
    }
  }

  async status(): Promise<PowerHostStatus> {
    this.#pruneExpired();
    const unavailable = this.#availabilityError();
    const available = unavailable === null;
    return {
      platform: 'win32',
      backend: 'windows-shutdown',
      supported: true,
      available,
      installSupported: false,
      helperBundled: available,
      helperInstalled: true,
      helperRunning: available,
      helperVersion: null,
      allowedUid: this.#uid,
      socketPath: '',
      pending:
        this.#pending === null
          ? null
          : { action: this.#pending.action, executeAt: this.#pending.executeAt },
      error: unavailable ?? this.#lastError,
    };
  }

  async invoke(input: PowerInvokeInput): Promise<PowerInvokeOutput> {
    const { action, delaySeconds } = validatePowerInvokeInput(input);
    const unavailable = this.#availabilityError();
    if (unavailable !== null) {
      throw new AppError(
        'POWER_HELPER_UNAVAILABLE',
        `Windows 电源执行器不可用：${unavailable}。请检查系统文件完整性，不会弹出任何授权或确认框。`,
      );
    }
    if (action === 'cancel') return this.#cancel();
    this.#pruneExpired();
    if (this.#pending !== null) {
      throw new AppError(
        'POWER_ALREADY_PENDING',
        '已有待执行的关机 / 重启计划，请先取消（可在 设置 › 电源控制 取消或调用 power action=cancel）。',
      );
    }
    if (action === 'sleep') {
      const result = await this.#runCommand(
        this.#rundll32ExePath,
        ['powrprof.dll,SetSuspendState', '0,1,0'],
        { timeoutMs: COMMAND_TIMEOUT_MS },
      );
      this.#assertSuccess(result, '休眠');
      this.#lastError = null;
      return {
        action: 'sleep',
        scheduled: true,
        delaySeconds: 0,
        executeAt: this.#now(),
        pending: null,
      };
    }
    const delay = delaySeconds ?? POWER_DELAY_DEFAULT_SECONDS;
    const flag = action === 'shutdown' ? '/s' : '/r';
    const result = await this.#runCommand(
      this.#shutdownExePath,
      [flag, '/f', '/t', String(delay)],
      { timeoutMs: COMMAND_TIMEOUT_MS },
    );
    this.#assertSuccess(result, action === 'shutdown' ? '关机' : '重启');
    const executeAt = this.#now() + delay * 1000;
    if (delay === 0) {
      this.#lastError = null;
      return {
        action,
        scheduled: true,
        delaySeconds: 0,
        executeAt,
        pending: null,
      };
    }
    // Windows 自身按 /t 延迟执行；本进程只维护待执行标记并在到期时清理。
    const token = this.#nextToken;
    this.#nextToken += 1;
    const timer = this.#setTimer(() => {
      if (this.#pending !== null && this.#pending.token === token) this.#pending = null;
    }, delay * 1000);
    timer.unref?.();
    this.#pending = { token, action, executeAt, timer };
    this.#lastError = null;
    return {
      action,
      scheduled: true,
      delaySeconds: delay,
      executeAt,
      pending: { action, executeAt },
    };
  }

  #assertSuccess(result: CommandResult, actionLabel: string): void {
    if (result.error !== undefined || result.status !== 0) {
      throw new AppError(
        'POWER_HELPER_ERROR',
        `Windows ${actionLabel}命令执行失败：${commandFailureDetail(result)}`,
      );
    }
  }

  async #cancel(): Promise<PowerInvokeOutput> {
    const current = this.#pending;
    if (current !== null && this.#now() >= current.executeAt) {
      this.#clearPending();
      throw new AppError('POWER_NOT_CANCELLABLE', '待执行的关机 / 重启已到执行时间，无法取消。');
    }
    const result = await this.#runCommand(this.#shutdownExePath, ['/a'], {
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    if (result.error !== undefined) {
      throw new AppError(
        'POWER_HELPER_ERROR',
        `无法执行 Windows 取消关机命令：${commandFailureDetail(result)}`,
      );
    }
    if (result.status === 0) {
      this.#clearPending();
      this.#lastError = null;
      return { action: 'cancel', cancelled: true, pending: null };
    }
    const status = result.status ?? -1;
    this.#clearPending();
    if (status === WINDOWS_NO_SHUTDOWN_IN_PROGRESS) {
      return { action: 'cancel', cancelled: false, pending: null };
    }
    if (WINDOWS_SHUTDOWN_IN_PROGRESS_CODES.has(status) || current !== null) {
      throw new AppError(
        'POWER_NOT_CANCELLABLE',
        `Windows 拒绝了取消请求，关机 / 重启可能已经开始或无法中止（${commandFailureDetail(result)}）。`,
      );
    }
    throw new AppError(
      'POWER_HELPER_ERROR',
      `Windows 取消关机命令失败：${commandFailureDetail(result)}`,
    );
  }

  async install(): Promise<PowerHostActionResult> {
    return {
      ok: false,
      status: await this.status(),
      error: {
        code: 'POWER_UNSUPPORTED',
        message:
          'Windows 使用系统自带关机命令（shutdown.exe / rundll32.exe），无需安装或卸载 helper。',
      },
    };
  }

  async uninstall(): Promise<PowerHostActionResult> {
    return {
      ok: false,
      status: await this.status(),
      error: {
        code: 'POWER_UNSUPPORTED',
        message: 'Windows 使用系统自带关机命令，无需安装或卸载 helper。',
      },
    };
  }

  async cancelScheduled(): Promise<PowerHostActionResult> {
    try {
      await this.invoke({ action: 'cancel' });
      return { ok: true, status: await this.status(), error: null };
    } catch (error) {
      const code = error instanceof AppError ? error.code : 'POWER_CANCEL_FAILED';
      return {
        ok: false,
        status: await this.status(),
        error: { code, message: errorMessage(error) },
      };
    }
  }
}
