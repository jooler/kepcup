import { spawn } from 'node:child_process';
import { AppError, powerInvokeInputSchema, type PowerAction } from '@kepcup/shared';

/**
 * Windows / Linux 电源执行器的公共部分（docs/design/70-macos-power-helper.md）：
 * - 入参校验与 macOS 侧同一套白名单（action + 有界整数 delaySeconds）；
 * - 异步命令执行器：只接受固定绝对路径命令 + 参数数组，shell 恒为 false，
 *   不拼接字符串、不经过 shell。
 */

export interface ValidatedPowerInvoke {
  action: PowerAction;
  delaySeconds?: number;
}

export function validatePowerInvokeInput(input: unknown): ValidatedPowerInvoke {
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
  return delaySeconds === undefined ? { action } : { action, delaySeconds };
}

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export interface CommandRunOptions {
  timeoutMs?: number;
}

export type CommandRunner = (
  command: string,
  args: string[],
  options?: CommandRunOptions,
) => Promise<CommandResult>;

export const defaultCommandRunner: CommandRunner = (command, args, options = {}) =>
  new Promise<CommandResult>((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: CommandResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawn(command, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        status: null,
        stdout: '',
        stderr: '',
        error: error instanceof Error ? error : new Error(String(error)),
      });
      return;
    }
    const timeoutMs = options.timeoutMs ?? 8000;
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // 忽略终止失败：超时仍按失败返回。
      }
      finish({ status: null, stdout, stderr, error: new Error(`命令在 ${timeoutMs}ms 内未结束`) });
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => finish({ status: null, stdout, stderr, error }));
    child.on('close', (code) => finish({ status: code, stdout, stderr }));
  });

export function commandFailureDetail(result: CommandResult): string {
  const output = `${result.stderr ?? ''}\n${result.stdout ?? ''}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(' ')
    .trim();
  if (output.length > 0) return output.slice(0, 400);
  if (result.error !== undefined) return result.error.message.slice(0, 400);
  return `退出码 ${String(result.status)}`;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
