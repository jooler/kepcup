import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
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
  type CommandRunner,
} from './common.js';
import { PrivilegedScriptError } from './helper-install.js';
import {
  POWER_POLKIT_RULE_PATH,
  assertLinuxUsername,
  buildPolkitInstallScript,
  buildPolkitUninstallScript,
  runPkexecScript,
} from './linux-install.js';
import type { PowerHost } from './power-host.js';

/**
 * Linux 电源执行器（docs/design/70-macos-power-helper.md §10）。
 *
 * - 后端：systemd-logind，经 `systemctl --no-ask-password --no-block poweroff|reboot|suspend`
 *   调用。`--no-ask-password` 保证未授权时立即失败返回结构化错误，绝不触发 polkit
 *   交互式认证弹窗（无人值守）。
 * - 无人值守授权：设置页一次性安装 polkit 规则（仅匹配当前用户的本地会话，允许
 *   power-off / reboot / suspend / hybrid-sleep）；安装时经 pkexec 弹一次管理员授权，
 *   运行期不再弹任何框。未安装规则时，本地活跃图形会话通常仍由默认 polkit 策略放行；
 *   锁屏 / 非活跃 / 无图形会话会失败并提示去设置页安装规则。
 * - 延迟关机 / 重启由本进程内存定时器计时（与 macOS helper 语义一致），到期执行
 *   systemctl；期间 cancel 直接清除定时器。计划与 macOS helper 一样不跨重启持久化，
 *   但取消始终是本机内存内的精确取消，不依赖外部 `shutdown -c`。
 * - 无 systemd / 无 polkit（容器、OpenRC 等）时返回结构化错误，不弹窗、不回退到
 *   sudo / shutdown / loginctl 交互式认证。
 */

export const LINUX_SYSTEMCTL_CANDIDATES = [
  '/usr/bin/systemctl',
  '/bin/systemctl',
  '/usr/local/bin/systemctl',
] as const;
export const LINUX_PKEXEC_CANDIDATES = [
  '/usr/bin/pkexec',
  '/bin/pkexec',
  '/usr/local/bin/pkexec',
] as const;
export const LINUX_POLKIT_DIRS = [
  '/etc/polkit-1',
  '/usr/share/polkit-1',
  '/usr/lib/polkit-1',
] as const;
export const LINUX_SYSTEMD_RUN_DIR = '/run/systemd/system';

export interface LinuxFileStat {
  uid: number;
  gid: number;
  mode: number;
}

export interface LinuxPowerHostOptions {
  fileExists?: (target: string) => boolean;
  /** 读取文件元数据（安装后校验规则文件属主 / 权限；测试注入）。 */
  statFile?: (target: string) => LinuxFileStat | null;
  runCommand?: CommandRunner;
  now?: () => number;
  username?: string;
  uid?: number;
  systemctlPath?: string;
  pkexecPath?: string;
  systemctlCandidates?: readonly string[];
  pkexecCandidates?: readonly string[];
  polkitRulePath?: string;
  polkitCheckPaths?: readonly string[];
  systemdRunDir?: string;
  runPrivileged?: (script: string) => Promise<void>;
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

interface PendingPlan {
  token: number;
  action: 'shutdown' | 'restart';
  executeAt: number;
  timer: ReturnType<typeof setTimeout>;
}

type LinuxPowerAction = 'shutdown' | 'restart' | 'sleep';

const COMMAND_TIMEOUT_MS = 8000;

function defaultUsername(): string {
  try {
    return os.userInfo().username;
  } catch {
    return '';
  }
}

export class LinuxPowerHost implements PowerHost {
  readonly #fileExists: (target: string) => boolean;
  readonly #statFile: (target: string) => LinuxFileStat | null;
  readonly #runCommand: CommandRunner;
  readonly #now: () => number;
  readonly #username: string;
  readonly #uid: number;
  readonly #systemctlCandidates: readonly string[];
  readonly #pkexecCandidates: readonly string[];
  readonly #systemctlPathOption: string | undefined;
  readonly #pkexecPathOption: string | undefined;
  readonly #polkitRulePath: string;
  readonly #polkitCheckPaths: readonly string[];
  readonly #systemdRunDir: string;
  readonly #runPrivilegedOption: ((script: string) => Promise<void>) | undefined;
  readonly #setTimer: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly #clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  #pending: PendingPlan | null = null;
  #nextToken = 1;
  #lastError: string | null = null;

  constructor(options: LinuxPowerHostOptions = {}) {
    this.#fileExists = options.fileExists ?? ((target) => existsSync(target));
    this.#statFile =
      options.statFile ??
      ((target) => {
        try {
          const stats = statSync(target);
          return { uid: stats.uid, gid: stats.gid, mode: stats.mode };
        } catch {
          return null;
        }
      });
    this.#runCommand = options.runCommand ?? defaultCommandRunner;
    this.#now = options.now ?? (() => Date.now());
    this.#username = options.username ?? defaultUsername();
    this.#uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0);
    this.#systemctlCandidates = options.systemctlCandidates ?? LINUX_SYSTEMCTL_CANDIDATES;
    this.#pkexecCandidates = options.pkexecCandidates ?? LINUX_PKEXEC_CANDIDATES;
    this.#systemctlPathOption = options.systemctlPath;
    this.#pkexecPathOption = options.pkexecPath;
    this.#polkitRulePath = options.polkitRulePath ?? POWER_POLKIT_RULE_PATH;
    this.#polkitCheckPaths = options.polkitCheckPaths ?? LINUX_POLKIT_DIRS;
    this.#systemdRunDir = options.systemdRunDir ?? LINUX_SYSTEMD_RUN_DIR;
    this.#runPrivilegedOption = options.runPrivileged;
    this.#setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.#clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  get supported(): boolean {
    return true;
  }

  #resolveExisting(explicit: string | undefined, candidates: readonly string[]): string | null {
    if (explicit !== undefined) return this.#fileExists(explicit) ? explicit : null;
    return candidates.find((candidate) => this.#fileExists(candidate)) ?? null;
  }

  #systemctlPath(): string | null {
    return this.#resolveExisting(this.#systemctlPathOption, this.#systemctlCandidates);
  }

  #pkexecPath(): string | null {
    return this.#resolveExisting(this.#pkexecPathOption, this.#pkexecCandidates);
  }

  #systemdRunning(): boolean {
    return this.#fileExists(this.#systemdRunDir);
  }

  #systemdAvailable(): boolean {
    return this.#systemdRunning() && this.#systemctlPath() !== null;
  }

  #polkitPresent(): boolean {
    return this.#polkitCheckPaths.some((candidate) => this.#fileExists(candidate));
  }

  #systemdError(): string | null {
    if (this.#systemctlPath() === null) return '未找到 systemctl（需要 systemd 系统）';
    if (!this.#systemdRunning()) {
      return '未检测到运行中的 systemd（当前系统可能使用 OpenRC 或容器环境）';
    }
    return null;
  }

  #prereqErrors(): string[] {
    const errors: string[] = [];
    const systemdError = this.#systemdError();
    if (systemdError !== null) errors.push(systemdError);
    if (!this.#polkitPresent()) errors.push('未检测到 polkit（无法安装免授权电源规则）');
    return errors;
  }

  #prereqError(): string | null {
    const errors = this.#prereqErrors();
    return errors.length === 0 ? null : errors.join('；');
  }

  #ruleInstalled(): boolean {
    return this.#fileExists(this.#polkitRulePath);
  }

  #clearPending(): void {
    if (this.#pending !== null) {
      this.#clearTimer(this.#pending.timer);
      this.#pending = null;
    }
  }

  async status(): Promise<PowerHostStatus> {
    const prereq = this.#prereqError();
    const systemd = this.#systemdAvailable();
    const available = prereq === null;
    return {
      platform: 'linux',
      backend: systemd ? 'linux-systemd-logind' : null,
      supported: true,
      available,
      installSupported: true,
      helperBundled: available,
      helperInstalled: this.#ruleInstalled(),
      helperRunning: available,
      helperVersion: null,
      allowedUid: this.#uid,
      socketPath: '',
      pending:
        this.#pending === null
          ? null
          : { action: this.#pending.action, executeAt: this.#pending.executeAt },
      error: prereq ?? this.#lastError,
    };
  }

  async invoke(input: PowerInvokeInput): Promise<PowerInvokeOutput> {
    const { action, delaySeconds } = validatePowerInvokeInput(input);
    const prereq = this.#prereqError();
    if (prereq !== null) {
      throw new AppError(
        'POWER_HELPER_UNAVAILABLE',
        `Linux 电源后端不可用：${prereq}。请让用户在 设置 › 电源控制 检查状态` +
          '（安装 polkit 规则时需管理员授权一次；之后执行关机 / 重启 / 休眠不会弹出任何授权或确认框）。',
      );
    }
    if (action === 'cancel') return this.#cancel();
    if (this.#pending !== null) {
      throw new AppError(
        'POWER_ALREADY_PENDING',
        '已有待执行的关机 / 重启计划，请先取消（可在 设置 › 电源控制 取消或调用 power action=cancel）。',
      );
    }
    if (action === 'sleep') {
      await this.#runPowerAction('sleep');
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
    const executeAt = this.#now() + delay * 1000;
    if (delay === 0) {
      await this.#runPowerAction(action);
      this.#lastError = null;
      return {
        action,
        scheduled: true,
        delaySeconds: 0,
        executeAt,
        pending: null,
      };
    }
    const token = this.#nextToken;
    this.#nextToken += 1;
    const timer = this.#setTimer(() => this.#fire(token), delay * 1000);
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

  #fire(token: number): void {
    if (this.#pending === null || this.#pending.token !== token) return;
    const action = this.#pending.action;
    this.#pending = null;
    void this.#runPowerAction(action)
      .then(() => {
        this.#lastError = null;
      })
      .catch((error: unknown) => {
        const verb = action === 'shutdown' ? '关机' : '重启';
        this.#lastError = `计划执行的${verb}失败：${errorMessage(error)}`;
      });
  }

  async #runPowerAction(action: LinuxPowerAction): Promise<void> {
    const systemctl = this.#systemctlPath();
    if (systemctl === null) {
      throw new AppError(
        'POWER_HELPER_UNAVAILABLE',
        'Linux 电源后端不可用：未找到 systemctl（需要 systemd 系统）。',
      );
    }
    const systemAction =
      action === 'shutdown' ? 'poweroff' : action === 'restart' ? 'reboot' : 'suspend';
    const result = await this.#runCommand(
      systemctl,
      ['--no-ask-password', '--no-block', systemAction],
      { timeoutMs: COMMAND_TIMEOUT_MS },
    );
    if (result.error !== undefined) {
      throw new AppError(
        'POWER_HELPER_ERROR',
        `无法执行 systemctl ${systemAction}：${commandFailureDetail(result)}`,
      );
    }
    if (result.status !== 0) {
      const detail = commandFailureDetail(result);
      if (
        /interactive authentication|authentication required|access denied|not authori[sz]ed|permission denied/i.test(
          detail,
        )
      ) {
        throw new AppError(
          'POWER_HELPER_UNAVAILABLE',
          'Linux 电源授权被拒绝（polkit）：请让用户在 设置 › 电源控制 安装 polkit 规则' +
            '（仅安装时需管理员授权一次；之后执行关机 / 重启 / 休眠不会弹出任何授权或确认框）。' +
            `（${detail}）`,
        );
      }
      throw new AppError(
        'POWER_HELPER_ERROR',
        `Linux systemctl ${systemAction} 执行失败：${detail}`,
      );
    }
  }

  async #cancel(): Promise<PowerInvokeOutput> {
    if (this.#pending === null) {
      return { action: 'cancel', cancelled: false, pending: null };
    }
    if (this.#now() >= this.#pending.executeAt) {
      throw new AppError('POWER_NOT_CANCELLABLE', '待执行的关机 / 重启已到执行时间，无法取消。');
    }
    this.#clearPending();
    this.#lastError = null;
    return { action: 'cancel', cancelled: true, pending: null };
  }

  #resolvePrivileged(): ((script: string) => Promise<void>) | null {
    if (this.#runPrivilegedOption !== undefined) return this.#runPrivilegedOption;
    const pkexecPath = this.#pkexecPath();
    if (pkexecPath === null) return null;
    return (script) => runPkexecScript(script, { pkexecPath });
  }

  async install(): Promise<PowerHostActionResult> {
    const systemdError = this.#systemdError();
    if (systemdError !== null) {
      return {
        ok: false,
        status: await this.status(),
        error: { code: 'POWER_SYSTEMD_UNAVAILABLE', message: systemdError },
      };
    }
    if (!this.#polkitPresent()) {
      return {
        ok: false,
        status: await this.status(),
        error: {
          code: 'POWER_POLKIT_UNAVAILABLE',
          message: '未检测到 polkit，无法安装电源授权规则。',
        },
      };
    }
    try {
      assertLinuxUsername(this.#username);
    } catch (error) {
      return {
        ok: false,
        status: await this.status(),
        error: {
          code: 'POWER_INSTALL_FAILED',
          message: `无法确定当前 Linux 用户名：${errorMessage(error)}`,
        },
      };
    }
    let script: string;
    try {
      script = buildPolkitInstallScript({
        username: this.#username,
        rulePath: this.#polkitRulePath,
      });
    } catch (error) {
      return {
        ok: false,
        status: await this.status(),
        error: {
          code: 'POWER_INSTALL_FAILED',
          message: `生成 polkit 规则安装脚本失败：${errorMessage(error)}`,
        },
      };
    }
    const runPrivileged = this.#resolvePrivileged();
    if (runPrivileged === null) {
      return {
        ok: false,
        status: await this.status(),
        error: {
          code: 'POWER_INSTALL_FAILED',
          message:
            '未找到 pkexec，无法请求管理员授权安装 polkit 规则。请安装 polkit（pkexec），' +
            `或以 root 身份手动将规则写入 ${this.#polkitRulePath}（规则内容见 docs/design/70-macos-power-helper.md）。`,
        },
      };
    }
    try {
      await runPrivileged(script);
    } catch (error) {
      if (error instanceof PrivilegedScriptError && error.kind === 'cancelled') {
        return {
          ok: false,
          status: await this.status(),
          error: {
            code: 'POWER_INSTALL_CANCELLED',
            message: '已取消管理员授权，polkit 规则未安装。',
          },
        };
      }
      return {
        ok: false,
        status: await this.status(),
        error: {
          code: 'POWER_INSTALL_FAILED',
          message: `安装 polkit 规则失败：${errorMessage(error)}`,
        },
      };
    }
    const status = await this.status();
    if (!status.helperInstalled) {
      return {
        ok: false,
        status,
        error: {
          code: 'POWER_INSTALL_FAILED',
          message: `polkit 规则安装完成但未检测到规则文件：${this.#polkitRulePath}`,
        },
      };
    }
    const stats = this.#statFile(this.#polkitRulePath);
    if (stats === null) {
      return {
        ok: false,
        status,
        error: {
          code: 'POWER_INSTALL_FAILED',
          message: `无法读取已安装的 polkit 规则文件状态：${this.#polkitRulePath}`,
        },
      };
    }
    if (stats.uid !== 0 || stats.gid !== 0 || (stats.mode & 0o777) !== 0o644) {
      return {
        ok: false,
        status,
        error: {
          code: 'POWER_INSTALL_FAILED',
          message:
            'polkit 规则文件属主或权限不正确（期望 root:root 0644，' +
            `实际 uid=${stats.uid} gid=${stats.gid} mode=${(stats.mode & 0o777).toString(8).padStart(4, '0')}）。`,
        },
      };
    }
    return { ok: true, status, error: null };
  }

  async uninstall(): Promise<PowerHostActionResult> {
    if (!this.#ruleInstalled()) {
      this.#clearPending();
      return { ok: true, status: await this.status(), error: null };
    }
    const runPrivileged = this.#resolvePrivileged();
    if (runPrivileged === null) {
      return {
        ok: false,
        status: await this.status(),
        error: {
          code: 'POWER_UNINSTALL_FAILED',
          message:
            '未找到 pkexec，无法请求管理员授权卸载 polkit 规则。请安装 polkit（pkexec），' +
            `或以 root 身份手动删除 ${this.#polkitRulePath}。`,
        },
      };
    }
    let script: string;
    try {
      script = buildPolkitUninstallScript({ rulePath: this.#polkitRulePath });
    } catch (error) {
      return {
        ok: false,
        status: await this.status(),
        error: {
          code: 'POWER_UNINSTALL_FAILED',
          message: `生成 polkit 规则卸载脚本失败：${errorMessage(error)}`,
        },
      };
    }
    try {
      await runPrivileged(script);
    } catch (error) {
      if (error instanceof PrivilegedScriptError && error.kind === 'cancelled') {
        return {
          ok: false,
          status: await this.status(),
          error: {
            code: 'POWER_UNINSTALL_CANCELLED',
            message: '已取消管理员授权，polkit 规则保留。',
          },
        };
      }
      return {
        ok: false,
        status: await this.status(),
        error: {
          code: 'POWER_UNINSTALL_FAILED',
          message: `卸载 polkit 规则失败：${errorMessage(error)}`,
        },
      };
    }
    this.#clearPending();
    const status = await this.status();
    if (status.helperInstalled) {
      return {
        ok: false,
        status,
        error: {
          code: 'POWER_UNINSTALL_FAILED',
          message: `polkit 规则卸载后仍检测到规则文件：${this.#polkitRulePath}`,
        },
      };
    }
    return { ok: true, status, error: null };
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
