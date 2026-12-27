/**
 * gh 子进程执行器：以数组传参、不经 shell 启动本机 GitHub CLI，
 * 凭据只通过环境变量注入，输出统一截断，错误按 GitHub 响应映射为可操作提示。
 */
import { spawn as nodeSpawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_TIMEOUT_MS,
  GH_INSTALL_HINT,
  MAX_OUTPUT_BYTES,
  MAX_STDERR_BYTES,
  ToolError,
  buildChildEnv,
  redactSecrets,
  truncateText,
} from './lib.mjs';

/** 创建插件私有的空配置目录（gh 只读写这里，不碰用户 ~/.config/gh）。 */
export function createPrivateConfigDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'kepcup-gh-config-'));
}

/** 删除插件私有配置目录（忽略错误）。 */
export function removePrivateConfigDir(dir) {
  if (typeof dir !== 'string' || dir === '') return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // 清理失败不影响主流程。
  }
}

/**
 * 把 gh 失败输出映射成中文可操作错误。
 * @param {{ stderr: string, stdout: string, exitCode: number | null, signalName?: string | null, secrets: string[] }} input
 */
export function mapGhFailure({ stderr, stdout, exitCode, signalName, secrets }) {
  const combined = redactSecrets(`${stderr ?? ''}\n${stdout ?? ''}`, secrets).trim();
  const excerpt = truncateText(combined.replace(/\s+/g, ' '), 600);
  const suffix = excerpt === '' ? '' : `（gh 输出：${excerpt}）`;

  if (/rate limit|secondary rate limit|HTTP 429|abuse detection|too many requests/i.test(combined)) {
    return new ToolError(
      'RATE_LIMITED',
      'GitHub 速率限制（429 / rate limit）：请等待几分钟后再试，不要连续重试；可用 get_rate_limit 查看剩余额度与重置时间。' +
        suffix,
    );
  }
  if (/HTTP 401|Bad credentials|Requires authentication|authentication token|invalid token|token.*expired/i.test(combined)) {
    return new ToolError(
      'TOKEN_INVALID',
      'GitHub 访问令牌无效、已过期或已被吊销（401）。请让用户到「扩展中心 → 已安装 → GitHub 连接 → 管理」检查该连接条目的访问令牌是否填写正确、是否对该主机有效；不要反复重试，也不要向用户索要令牌。' +
        suffix,
    );
  }
  if (/HTTP 403|Resource not accessible|Must be an admin|must have admin|write access to repository not granted|Forbidden/i.test(combined)) {
    return new ToolError(
      'FORBIDDEN',
      'GitHub 拒绝了请求（403）：当前访问令牌缺少所需权限或 scope，或对目标资源无权访问。请让用户检查该令牌的权限 / scope（如 repo、read:org、workflow、actions:read 等）以及仓库权限；不要反复重试。' +
        suffix,
    );
  }
  if (/HTTP 404|Not Found|Could not resolve to a (?:Repository|User)/i.test(combined)) {
    return new ToolError(
      'NOT_FOUND',
      '找不到目标资源（404）：请核对 repo（owner/repo）是否正确、目标 Issue / PR / Release / 工作流是否存在，以及当前令牌是否有权访问该仓库（私有仓库需要相应权限）。' +
        suffix,
    );
  }
  if (/HTTP 422|Validation Failed|Unprocessable/i.test(combined)) {
    return new ToolError(
      'UNPROCESSABLE',
      'GitHub 校验失败（422）：请按返回信息检查参数（如标题 / 正文为空、分支不存在、标签不存在、head 与 base 相同等）。' +
        suffix,
    );
  }
  if (/HTTP 409|merge conflict|already exists|Head branch was modified|not mergeable/i.test(combined)) {
    return new ToolError(
      'CONFLICT',
      '操作冲突（409）：可能已存在同名资源、PR 不可合并或 head 分支已被修改；请先查询现状再决定下一步。' +
        suffix,
    );
  }
  if (/dial tcp|no such host|connection refused|TLS handshake timeout|i\/o timeout|network is unreachable|proxyconnect|unexpected EOF/i.test(combined)) {
    return new ToolError(
      'NETWORK',
      '连接 GitHub 失败（网络异常）：请检查本机网络、代理设置与连接条目里的主机名；稍后可重试一次。' +
        suffix,
    );
  }
  const code = exitCode === null || exitCode === undefined ? signalName ?? 'null' : exitCode;
  return new ToolError('GH_COMMAND_FAILED', `gh 命令执行失败（退出码 ${code}）。${suffix}`);
}

/** 解析 `gh --version` 第一行。 */
export function parseGhVersion(output) {
  const first = String(output ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== '');
  if (first === undefined) return { version: 'unknown', raw: '' };
  const match = first.match(/gh version\s+([^\s]+)/i);
  return { version: match === null ? 'unknown' : match[1], raw: first };
}

export class GhRunner {
  /**
   * @param {{
   *   host: string,
   *   token: string,
   *   ghPath: string | null,
   *   configDir: string,
   *   timeoutMs?: number,
   *   maxOutputBytes?: number,
   *   env?: Record<string, string | undefined>,
   *   platform?: string,
   *   log?: (line: string) => void,
   * }} options
   */
  constructor(options) {
    this.host = options.host;
    this.token = options.token;
    this.ghPath = options.ghPath;
    this.configDir = options.configDir;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.log = options.log ?? (() => {});
    /** 正在运行的 gh 子进程句柄（服务退出时统一中止，避免孤儿进程）。 */
    this.active = new Set();
    this.shuttingDown = false;
    this.childEnv =
      this.ghPath === null
        ? null
        : buildChildEnv({
            baseEnv: this.env,
            host: this.host,
            token: this.token,
            configDir: this.configDir,
            ghPath: this.ghPath,
          });
  }

  /**
   * 运行一条 gh 命令。args 为完整参数数组（不含 gh 本身），绝不经过 shell。
   * @param {string[]} args
   * @param {{ signal?: AbortSignal, input?: string, timeoutMs?: number, acceptExitCodes?: number[] }} [options]
   * @returns {Promise<{ stdout: string, stderr: string, exitCode: number | null, truncated: boolean }>}
   */
  run(args, options = {}) {
    if (this.ghPath === null || this.childEnv === null) {
      return Promise.reject(
        new ToolError(
          'GH_NOT_FOUND',
          `没有找到本机 GitHub CLI（gh），无法执行 GitHub 操作。${GH_INSTALL_HINT}`,
        ),
      );
    }
    const signal = options.signal;
    if (this.shuttingDown || signal?.aborted === true) {
      return Promise.reject(new ToolError('CANCELLED', '操作已取消。'));
    }
    const argv = args.map((item) => String(item));
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const acceptExitCodes = new Set(options.acceptExitCodes ?? []);
    this.log(`run gh ${argv.slice(0, 3).join(' ')}`);

    return new Promise((resolve, reject) => {
      let child;
      try {
        child = nodeSpawn(this.ghPath, argv, {
          cwd: this.configDir,
          env: this.childEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          shell: false,
          // POSIX：放进独立进程组，超时 / 取消时整组终止（连同 gh 派生的 git / credential helper）。
          detached: this.platform !== 'win32',
        });
      } catch (error) {
        reject(
          new ToolError(
            'GH_EXEC_FAILED',
            `无法启动 gh：${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        return;
      }

      const stdoutChunks = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stderrChunks = [];
      let truncated = false;
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let forceKillTimer = null;
      let timeoutTimer = null;

      const killChild = (signalName = 'SIGTERM') => {
        const pid = child.pid;
        if (this.platform === 'win32') {
          if (pid !== undefined) {
            const args = ['/PID', String(pid), '/T'];
            if (signalName === 'SIGKILL') args.push('/F');
            try {
              spawnSync('taskkill', args, { windowsHide: true, stdio: 'ignore' });
            } catch {
              // 忽略：回落 child.kill。
            }
          }
          try {
            child.kill(signalName);
          } catch {
            // 已退出。
          }
          return;
        }
        // 已退出时 process.kill(-pid) 会报 ESRCH，静默。
        if (pid !== undefined) {
          try {
            process.kill(-pid, signalName);
            return;
          } catch {
            // 进程组已不存在或不可用，回落单个进程。
          }
        }
        try {
          child.kill(signalName);
        } catch {
          // 已退出。
        }
      };
      const scheduleForceKill = () => {
        if (forceKillTimer !== null) return;
        forceKillTimer = setTimeout(() => killChild('SIGKILL'), 1500);
        forceKillTimer.unref?.();
      };

      const onAbort = () => {
        aborted = true;
        killChild('SIGTERM');
        scheduleForceKill();
      };
      if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true });

      // 登记到活动集合：服务收到退出信号 / 输入关闭时 abortAll() 逐个中止并等待进程闭包。
      let resolveFinished;
      const handle = {
        finished: new Promise((resolve) => {
          resolveFinished = resolve;
        }),
        terminate: () => {
          aborted = true;
          killChild('SIGTERM');
          scheduleForceKill();
        },
      };
      this.active.add(handle);
      const release = () => {
        if (this.active.delete(handle)) resolveFinished();
      };

      if (timeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          killChild('SIGTERM');
          scheduleForceKill();
        }, timeoutMs);
      }

      child.stdout.on('data', (chunk) => {
        if (truncated) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (stdoutBytes + buffer.length > this.maxOutputBytes) {
          const remain = Math.max(0, this.maxOutputBytes - stdoutBytes);
          if (remain > 0) stdoutChunks.push(buffer.subarray(0, remain));
          stdoutBytes += buffer.length;
          truncated = true;
          killChild('SIGTERM');
          scheduleForceKill();
          return;
        }
        stdoutChunks.push(buffer);
        stdoutBytes += buffer.length;
      });
      child.stderr.on('data', (chunk) => {
        if (stderrBytes >= MAX_STDERR_BYTES) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remain = MAX_STDERR_BYTES - stderrBytes;
        stderrChunks.push(remain < buffer.length ? buffer.subarray(0, remain) : buffer);
        stderrBytes += Math.min(buffer.length, remain);
      });
      child.on('error', (error) => {
        release();
        if (settled) return;
        settled = true;
        if (timeoutTimer !== null) clearTimeout(timeoutTimer);
        if (forceKillTimer !== null) clearTimeout(forceKillTimer);
        if (signal !== undefined) signal.removeEventListener('abort', onAbort);
        const code = error && typeof error === 'object' ? error.code : undefined;
        if (code === 'ENOENT' || code === 'EACCES') {
          reject(
            new ToolError(
              'GH_NOT_FOUND',
              `无法启动本机 GitHub CLI（gh，${this.ghPath}）：${error.message}。${GH_INSTALL_HINT}`,
            ),
          );
          return;
        }
        reject(new ToolError('GH_EXEC_FAILED', `运行 gh 失败：${error.message}`));
      });
      child.on('close', (exitCode, signalName) => {
        release();
        if (settled) return;
        settled = true;
        if (timeoutTimer !== null) clearTimeout(timeoutTimer);
        if (forceKillTimer !== null) clearTimeout(forceKillTimer);
        if (signal !== undefined) signal.removeEventListener('abort', onAbort);
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        if (aborted) {
          reject(new ToolError('CANCELLED', '操作已取消。'));
          return;
        }
        if (timedOut) {
          const seconds = Math.max(1, Math.round(timeoutMs / 1000));
          reject(
            new ToolError(
              'GH_TIMEOUT',
              `gh 命令超过 ${seconds} 秒仍未结束，已中止。请把操作拆成更小的步骤；写操作在超时后可能已在 GitHub 生效，重试前先用只读工具确认结果。`,
            ),
          );
          return;
        }
        if (truncated) {
          // 输出超过上限：已主动中止并保留前段，按部分成功返回，由工具层标注截断。
          resolve({ stdout, stderr, exitCode: exitCode ?? 0, truncated: true });
          return;
        }
        if (exitCode !== 0 && !acceptExitCodes.has(exitCode)) {
          reject(
            mapGhFailure({
              stderr,
              stdout,
              exitCode,
              signalName,
              secrets: [this.token],
            }),
          );
          return;
        }
        resolve({ stdout, stderr, exitCode: exitCode ?? 0, truncated: false });
      });

      child.stdin.on('error', () => {
        // 子进程提前退出时忽略 EPIPE。
      });
      if (typeof options.input === 'string') child.stdin.end(options.input);
      else child.stdin.end();
    });
  }

  /**
   * 中止全部在跑的 gh 子进程（先 SIGTERM，1.5 秒后 SIGKILL），并等待它们退出或宽限期到点。
   * 之后就拒绝新的 run()；给服务退出流程用，保证配置目录不会在子进程仍运行时被删。
   * @param {{ graceMs?: number }} [options]
   */
  abortAll({ graceMs = 3000 } = {}) {
    this.shuttingDown = true;
    const handles = Array.from(this.active);
    for (const handle of handles) {
      try {
        handle.terminate();
      } catch {
        // 忽略：单个句柄失败不影响其余处理。
      }
    }
    if (handles.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, graceMs);
      timer.unref?.();
      Promise.all(handles.map((handle) => handle.finished)).then(finish, finish);
    });
  }
}
