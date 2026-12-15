import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SandboxManager, type SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';

import { alwaysDeniedDomainEntries } from './policy.js';
import { isInsideAsarArchive, resolveBundledSeccompApplyPath } from './seccomp-path.js';
import type {
  SandboxAvailability,
  SandboxBackend,
  SandboxBackendKind,
  SandboxExecRequest,
  SandboxExecResult,
  SandboxPolicy,
} from './types.js';
import { canonicalPath, type AppPaths } from '../infra/paths.js';
import type { CoreLogger } from '../infra/logger.js';

export interface SrtBackendOptions {
  paths: AppPaths;
  logger: CoreLogger;
  platform: string;
  /** Bundled binaries directory (rg / bwrap / socat), when present. */
  bundledBinDir: string | null;
}

/** Shape of the network block handed to srt. */
interface SrtNetworkConfig {
  allowedDomains: string[];
  deniedDomains: string[];
  deniedResolvedAddresses: string[];
  strictAllowlist: boolean;
  allowLocalBinding: boolean;
}

/** Loopback entries removable when the conversation may use local ports. */
const LOOPBACK_ENTRIES = new Set(['localhost', '127.0.0.0/8', '0.0.0.0/8', '::1']);

/**
 * Filesystem block for srt (allow-by-default reads with deny-then-allow
 * carve-outs). Exported so the P12 enhanced backends reuse the exact same
 * rule layer instead of copying it (docs/dev/phases/
 * P12-windows-and-enhanced-sandbox.md 任务 6).
 *
 * D140-2: srt's `getDefaultWritePaths` (sandbox-utils.js) auto-allows its
 * HOME_CONVENIENCE_WRITE_DIRS — `~/.npm/_logs` and `~/.claude/debug` —
 * whenever the home is not read-denied. The read side was widened (the home
 * is no longer denied), so those paths MUST be denied explicitly to keep the
 * write surface byte-for-byte unchanged: sandboxed commands never write
 * them. What the sandbox itself needs (stdio, /tmp/claude) is always in
 * that default list and stays allowed, as before. The mount-based enhanced
 * backends are unaffected: Podman/WSL never see the host home (their write
 * surface is the mounts), and for these backends the entries below name
 * guest-absent paths, which srt skips; Lima mounts the host home at the
 * same path and needs them exactly like the host srt backend.
 */
export function srtFilesystemFor(policy: SandboxPolicy): SandboxRuntimeConfig['filesystem'] {
  const home = canonicalPath(os.homedir());
  return {
    denyRead: policy.denyRead,
    // Read model: allow-by-default, denyRead carves out (data home,
    // sensitive list, protect globs), allowRead re-opens holes inside those
    // denies (grants, the workdir, toolchains under the data home).
    allowRead: [...policy.readOnly, ...policy.readWrite],
    allowWrite: policy.readWrite,
    // Read-wide counterweight (see the D140-2 note above): pin srt's home
    // convenience write paths closed. D154 policy-level write denies (the
    // Bot Home protect names) ride on top. Only macOS srt enforces these
    // glob entries: srt 0.0.78's `stripWriteGlobs` silently drops
    // glob-containing denyWrite paths on Linux, so the Linux host srt,
    // Lima/WSL/Podman guests keep the whole-directory ro/rw mode as their
    // only guarantee (same residual risk as mount-style workdirs).
    denyWrite: [
      path.join(home, '.npm', '_logs'),
      path.join(home, '.claude', 'debug'),
      ...(policy.denyWrite ?? []),
    ],
  };
}

/** Exposed for policy unit tests; srt shapes never leave this module. */
export function srtNetworkConfigFor(policy: SandboxPolicy): SrtNetworkConfig {
  const { domains, resolvedAddresses } = alwaysDeniedDomainEntries();
  // A workdir-bound conversation may listen on and reach localhost (dev
  // servers): srt's allowLocalBinding opens bind/inbound/loopback-outbound
  // in the sandbox profile, and the loopback deny entries must leave the
  // proxy blocklists. Loopback traffic itself bypasses the proxy via
  // NO_PROXY, so this pairing is what makes `curl localhost:<port>` work.
  // Intranet / link-local / metadata stays denied in every mode.
  const allowLocalhost = policy.network.allowLocalhost === true;
  const filterLoopback = (entries: string[]) =>
    allowLocalhost ? entries.filter((entry) => !LOOPBACK_ENTRIES.has(entry)) : entries;
  return {
    // Open mode relies on the sandboxAskCallback (always-allow in P02);
    // allowlist and none modes are strict so nothing falls through.
    allowedDomains: policy.network.mode === 'allowlist' ? policy.network.allowDomains : [],
    deniedDomains: filterLoopback(domains),
    deniedResolvedAddresses: filterLoopback(resolvedAddresses),
    strictAllowlist: policy.network.mode !== 'open',
    allowLocalBinding: allowLocalhost,
  };
}

/**
 * Environment variables a sandboxed command may inherit from the host
 * (BR-P02-008): identity, locale, tool lookup and the temp directory.
 * Everything else — including whatever secrets the Electron host process
 * carries — never reaches `env`/`printenv` inside the sandbox. Cache and
 * toolchain variables are overlaid separately from the sandbox policy.
 */
const CHILD_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_COLLATE',
  'LC_MESSAGES',
  'LC_NUMERIC',
  'LC_TIME',
  'TZ',
  'TERM',
  'TMPDIR',
] as const;

/**
 * srt 0.0.78's seatbelt profile allows a fixed `sysctl-read` list and has no
 * hook to extend it. macOS 26 libsystem reads `kern.iossupportversion` during
 * process start (bash, sleep, python); the denial is the same class as the
 * `kern.osproductversion` entry already on that list — a read-only OS
 * compatibility string, not a secret. macOS also queries `system-info
 * vfs.disk-space` (statfs / df / node / git) and the profile allows no
 * `system-info` operation at all, so every command logs a harmless denial.
 * Insert both read-only rules into the generated profile. Linux bwrap
 * commands do not contain the anchors and are returned unchanged. A future
 * srt that already lists them is left alone.
 */
export function allowMacosStartupSysctls(wrapped: string): string {
  // Patch only the profile argument between `sandbox-exec -p` and the shell
  // invocation; the wrapped string also contains the user's command, whose
  // text must never be mistaken for the profile or modified.
  const marker = '/usr/bin/sandbox-exec -p ';
  const markerAt = wrapped.indexOf(marker);
  if (markerAt < 0) return wrapped;
  const quoteStart = markerAt + marker.length;
  if (wrapped[quoteStart] !== "'") return wrapped;
  let cursor = quoteStart + 1;
  let profile = '';
  while (cursor < wrapped.length) {
    if (wrapped[cursor] === "'") {
      if (wrapped.startsWith(`'"'"'`, cursor)) {
        profile += "'";
        cursor += 5;
        continue;
      }
      break;
    }
    profile += wrapped[cursor]!;
    cursor += 1;
  }
  if (cursor >= wrapped.length) return wrapped;
  const after = wrapped.slice(cursor + 1);
  // A real srt wrapper continues with `<shell> -c <command>` and carries the
  // srt profile header; Linux bwrap wrappers do not contain this marker.
  if (!/^ \S+ -c /.test(after) || !profile.startsWith('(version 1)')) return wrapped;
  let patched = profile;
  const sysctlRule = '(sysctl-name "kern.iossupportversion")';
  if (!patched.includes(sysctlRule)) {
    const anchor = '(sysctl-name "kern.osproductversion")';
    if (patched.includes(anchor)) {
      patched = patched.replace(anchor, `${anchor}\n  ${sysctlRule}`);
    }
  }
  if (!patched.includes('(info-type "vfs.disk-space")')) {
    const anchor = '(allow distributed-notification-post)';
    if (patched.includes(anchor)) {
      patched = patched.replace(
        anchor,
        `(allow system-info (info-type "vfs.disk-space"))\n${anchor}`,
      );
    }
  }
  if (patched === profile) return wrapped;
  return `${wrapped.slice(0, quoteStart)}'${patched.replace(/'/g, `'"'"'`)}'${after}`;
}

/** Builds the child process environment from the allowlist plus `policy` env. */
export function childEnvFor(base: NodeJS.ProcessEnv, policyEnv: Record<string, string>): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {};
  for (const name of CHILD_ENV_ALLOWLIST) {
    const value = base[name];
    if (value !== undefined) child[name] = value;
  }
  return { ...child, ...policyEnv };
}

/**
 * srt backend (@anthropic-ai/sandbox-runtime). Every srt import lives here;
 * the rest of the core only sees the SandboxBackend interface.
 *
 * srt exposes one global SandboxManager whose proxy enforces the *global*
 * network config, while filesystem rules are per-command (customConfig).
 * Commands with different network policies therefore cannot safely overlap:
 * the backend drains all in-flight commands before switching the active
 * network policy (`updateConfig`).
 */
export class SrtSandboxBackend implements SandboxBackend {
  readonly kind: SandboxBackendKind = 'srt';
  readonly #opts: SrtBackendOptions;
  #availability: SandboxAvailability | null = null;
  #initializePromise: Promise<void> | null = null;
  #activeNetworkKey: string | null = null;
  /** Serializes the check-switch-register sequence (see #runWithNetworkPolicy). */
  #policyMutex: Promise<unknown> = Promise.resolve();
  /** Commands currently running under the active network policy. */
  #inFlight = 0;
  #drainWaiters: Array<() => void> = [];

  constructor(opts: SrtBackendOptions) {
    this.#opts = opts;
  }

  async probe(force = false): Promise<SandboxAvailability> {
    if (this.#availability !== null && !force) return this.#availability;
    const verdict = await this.#probeOnce();
    this.#availability = verdict;
    return verdict;
  }

  lastAvailability(): SandboxAvailability | null {
    return this.#availability;
  }

  async #probeOnce(): Promise<SandboxAvailability> {
    if (this.#opts.platform !== 'darwin' && this.#opts.platform !== 'linux') {
      return {
        backend: 'none',
        available: false,
        reason: `当前平台（${this.#opts.platform}）暂不支持沙箱，命令不会执行`,
      };
    }
    try {
      const rgConfig = this.#ripgrepConfig();
      const deps =
        rgConfig !== undefined
          ? await SandboxManager.checkDependenciesAsync(rgConfig)
          : SandboxManager.checkDependencies();
      if (deps.errors.length > 0) {
        const isLinux = this.#opts.platform === 'linux';
        return {
          backend: 'srt',
          available: false,
          reason: `沙箱依赖缺失：${deps.errors.join('；')}`,
          fixHint: isLinux
            ? '请安装沙箱依赖：sudo apt install bubblewrap socat（Debian/Ubuntu）或 sudo dnf install bubblewrap socat（Fedora）'
            : undefined,
        };
      }
    } catch (error) {
      return {
        backend: 'srt',
        available: false,
        reason: `沙箱依赖检测失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }

    // A minimal real command is the honest check: it exercises sandbox-exec /
    // bubblewrap end to end, including Linux user-namespace restrictions.
    try {
      const policy = this.#trialPolicy();
      await this.#initialize(this.#baseRuntimeConfig({
        network: srtNetworkConfigFor(policy),
        filesystem: this.#toSrtFilesystem(policy),
      }));
      const wrapped = allowMacosStartupSysctls(
        await SandboxManager.wrapWithSandbox('true', undefined, undefined, undefined, {
          commandId: 'kepcup-probe',
          commandText: 'true',
        }),
      );
      const trial = await this.#spawnWrapped(wrapped, os.tmpdir(), {}, 30_000, undefined, undefined);
      if (trial.exitCode !== 0) {
        return {
          backend: 'srt',
          available: false,
          reason: selfTestFailureReason(trial.exitCode, trial.stderr),
        };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const userns = /user.?namespace|apparmor|bwrap|Operation not permitted/i.test(message);
      return {
        backend: 'srt',
        available: false,
        reason: `沙箱初始化失败：${message}`,
        fixHint:
          this.#opts.platform === 'linux' && userns
            ? 'Ubuntu 24.04 等发行版限制了用户命名空间。在终端执行：sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0，然后重新检测'
            : undefined,
      };
    }
    return { backend: 'srt', available: true };
  }

  async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
    const availability = await this.probe();
    if (!availability.available) {
      const details = availability.fixHint ? `（修复提示：${availability.fixHint}）` : '';
      throw new Error(`SANDBOX_UNAVAILABLE: ${availability.reason ?? '沙箱不可用'}${details}`);
    }

    const policy = req.policy;
    // The whole wrap+run sequence must happen under one network policy: the
    // check-and-switch is serialized by the mutex and the command registers
    // as in-flight before the mutex is released, so a concurrent policy
    // switch cannot land between check and spawn.
    return this.#runWithNetworkPolicy(JSON.stringify(srtNetworkConfigFor(policy)), policy, async () => {
      const commandId = `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      let wrapped: string;
      try {
        // Filesystem rules are compiled per command; network rules live in the
        // global proxy config maintained by #runWithNetworkPolicy.
        wrapped = allowMacosStartupSysctls(
          await SandboxManager.wrapWithSandbox(
            req.command,
            undefined,
            { filesystem: this.#toSrtFilesystem(policy) },
            req.signal ?? undefined,
            { commandId, commandText: req.command },
          ),
        );
      } catch (error) {
        throw new Error(
          `SANDBOX_POLICY_DENIED: 无法生成沙箱规则：${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }

      const exit = await this.#spawnWrapped(
        wrapped,
        req.cwd,
        policy.env,
        req.timeoutMs,
        req.signal ?? undefined,
        req.onOutput,
      );
      // Violation monitors stream asynchronously (macOS `log stream`, Linux
      // seccomp observer): a command that fails instantly can outpace its own
      // file-read deny event. Give the store a short grace period before
      // reading it, extended for FAILED commands — a denial surfaces as a
      // non-zero exit, and under load the stream event can lag the process by
      // more than the fixed grace (successful commands skip the extra wait).
      const store = SandboxManager.getSandboxViolationStore();
      let violations = store.getViolationsForCommand(commandId);
      if (violations.length === 0 && exit.exitCode !== 0 && exit.exitCode !== null) {
        const deadline = Date.now() + 2_000;
        while (violations.length === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 150));
          violations = store.getViolationsForCommand(commandId);
        }
      } else if (violations.length === 0) {
        await new Promise((r) => setTimeout(r, 300));
        violations = store.getViolationsForCommand(commandId);
      }
      SandboxManager.cleanupAfterCommand();
      return {
        exitCode: exit.exitCode,
        stdout: exit.stdout,
        stderr: exit.stderr,
        timedOut: exit.timedOut,
        violations: violations.map((v) => ({ line: v.line, command: v.command })),
      };
    });
  }

  // --- internals -------------------------------------------------------------

  #ripgrepConfig(): { command: string } | undefined {
    if (this.#opts.platform !== 'linux') return undefined;
    const bundled = this.#opts.bundledBinDir ? path.join(this.#opts.bundledBinDir, 'rg') : null;
    const command = bundled !== null && existsSync(bundled) ? bundled : 'rg';
    return { command };
  }

  #platformPaths(): Partial<SandboxRuntimeConfig> {
    if (this.#opts.platform !== 'linux') return {};
    const dir = this.#opts.bundledBinDir;
    const pick = (name: string): string | undefined => {
      const candidate = dir ? path.join(dir, name) : null;
      return candidate !== null && existsSync(candidate) ? candidate : undefined;
    };
    const applyPath = resolveBundledSeccompApplyPath();
    return {
      bwrapPath: pick('bwrap'),
      socatPath: pick('socat'),
      // Packaged builds resolve the helper inside app.asar. Electron reports
      // that path as existing, but execve fails with ENOTDIR (shell exit 126)
      // and every command drops into per-command confirmation. The unpacked
      // ELF is the one the kernel can run; it has to ride on every config
      // because SandboxManager.updateConfig replaces the session config.
      ...(applyPath !== null ? { seccomp: { applyPath } } : {}),
    };
  }

  /**
   * Session-level srt config. `initialize()` re-checks dependencies without the
   * ripgrep argument we pass to `checkDependenciesAsync`, so the custom rg
   * path must live on the config (otherwise Linux CI falls back to PATH `rg`
   * and fails with "ripgrep (rg) not found" even when the bundled binary is
   * present under apps/desktop/resources/bin/).
   */
  #baseRuntimeConfig(partial: SandboxRuntimeConfig): SandboxRuntimeConfig {
    const rg = this.#ripgrepConfig();
    return {
      ...partial,
      ...this.#platformPaths(),
      ...(rg !== undefined ? { ripgrep: rg } : {}),
    };
  }

  #trialPolicy(): SandboxPolicy {
    return {
      readWrite: [os.tmpdir()],
      readOnly: [],
      denyRead: [this.#opts.paths.home],
      network: { mode: 'none', allowDomains: [] },
      env: {},
    };
  }

  #toSrtFilesystem(policy: SandboxPolicy): SandboxRuntimeConfig['filesystem'] {
    const filesystem = srtFilesystemFor(policy);
    const helperDirs = this.#seccompHelperDirs();
    if (helperDirs.length === 0 || filesystem === undefined) return filesystem;
    return { ...filesystem, allowRead: [...(filesystem.allowRead ?? []), ...helperDirs] };
  }

  /**
   * Linux: srt runs its `apply-seccomp` helper *inside* the bwrap namespace, so
   * the directory it lives in must stay readable there. A checkout or install
   * under the (denied) user home would otherwise hide it and every command
   * would die with `apply-seccomp: No such file or directory` (exit 127).
   */
  #seccompHelperDirs(): string[] {
    if (this.#opts.platform !== 'linux') return [];
    const dirs = new Set<string>();
    const bundled = this.#opts.bundledBinDir;
    if (
      bundled !== null &&
      !isInsideAsarArchive(bundled) &&
      existsSync(path.join(bundled, 'apply-seccomp'))
    ) {
      dirs.add(bundled);
    }
    // Only a real directory. Binding `app.asar/.../vendor/seccomp` makes bwrap
    // fail: app.asar is a file, so the path is "Not a directory".
    const applyPath = resolveBundledSeccompApplyPath();
    if (applyPath !== null) dirs.add(path.dirname(applyPath));
    return [...dirs];
  }

  /**
   * Serializes network-policy switching against running commands. The mutex
   * guards the check-switch-register sequence; a switch drains every command
   * that registered under the previous policy before calling updateConfig, so
   * no command is ever judged by another conversation's network rules.
   */
  async #runWithNetworkPolicy<T>(
    key: string,
    policy: SandboxPolicy,
    body: () => Promise<T>,
  ): Promise<T> {
    const gate = this.#policyMutex;
    const registration = gate.then(async () => {
      if (this.#activeNetworkKey !== key) {
        while (this.#inFlight > 0) {
          await new Promise<void>((resolve) => this.#drainWaiters.push(resolve));
        }
        if (this.#activeNetworkKey !== key) {
          const network = srtNetworkConfigFor(policy);
          // A probe already initialized the manager (with the trial policy):
          // never re-initialize — apply this policy through updateConfig, or
          // the first command after a probe would silently keep the trial
          // network config (this is exactly how allowLocalBinding was lost).
          if (this.#initializePromise === null) {
            await this.#initialize(this.#baseRuntimeConfig({
              network,
              filesystem: this.#toSrtFilesystem(policy),
            }));
          } else {
            SandboxManager.updateConfig(
              this.#baseRuntimeConfig({
                network,
                filesystem: this.#toSrtFilesystem(policy),
              }),
            );
          }
          this.#activeNetworkKey = key;
        }
      }
      this.#inFlight += 1;
    });
    this.#policyMutex = registration.catch(() => {});
    await registration;
    try {
      return await body();
    } finally {
      this.#inFlight -= 1;
      if (this.#inFlight === 0 && this.#drainWaiters.length > 0) {
        const waiters = this.#drainWaiters;
        this.#drainWaiters = [];
        for (const waiter of waiters) waiter();
      }
    }
  }

  /** Lazily starts the sandbox (proxies, violation monitors). */
  #initialize(baseConfig?: SandboxRuntimeConfig): Promise<void> {
    if (this.#initializePromise !== null) return this.#initializePromise;
    if (baseConfig === undefined) {
      // Already initialized in a previous probe/exec; nothing to await.
      return Promise.resolve();
    }
    this.#initializePromise = SandboxManager.initialize(baseConfig, async () => true, true)
      .then(() => {
        this.#opts.logger.info('sandbox initialized (srt)');
      })
      .catch((error) => {
        this.#initializePromise = null;
        this.#availability = {
          backend: 'srt',
          available: false,
          reason: `沙箱初始化失败：${error instanceof Error ? error.message : String(error)}`,
        };
        throw error;
      });
    return this.#initializePromise;
  }

  /** Spawns the wrapped command and kills the whole process tree on timeout/abort. */
  #spawnWrapped(
    command: string,
    cwd: string,
    env: Record<string, string>,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    onOutput: ((chunk: string) => void) | undefined,
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
    return new Promise((resolve) => {
      const child = spawn(command, {
        shell: true,
        cwd,
        env: childEnvFor(process.env, env),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });

      // Bytes are accumulated raw and decoded once at the end: decoding per
      // chunk corrupts multi-byte UTF-8 sequences that straddle a chunk
      // boundary and loses binary data silently (BR-P09-006). The streaming
      // onOutput callback keeps its per-chunk approximation (progress display
      // only).
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let timedOut = false;
      let settled = false;

      const killTree = () => {
        if (child.pid === undefined) return;
        try {
          if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      };

      const timeoutHandle = setTimeout(() => {
        timedOut = true;
        killTree();
      }, timeoutMs);
      timeoutHandle.unref?.();

      const onAbort = () => {
        killTree();
      };
      if (signal !== undefined) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }

      child.stdout?.on('data', (data: Buffer) => {
        stdoutChunks.push(data);
        onOutput?.(data.toString('utf8'));
      });
      child.stderr?.on('data', (data: Buffer) => {
        stderrChunks.push(data);
        onOutput?.(data.toString('utf8'));
      });

      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        signal?.removeEventListener('abort', onAbort);
        resolve({
          exitCode: 127,
          stdout: decodeChunks(stdoutChunks),
          stderr: `${decodeChunks(stderrChunks)}\n${String(error)}`,
          timedOut,
        });
      });

      // 'exit' can fire before stdout is fully read, which drops output
      // (exit 0 with empty stdout). 'close' waits until stdio is drained.
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        signal?.removeEventListener('abort', onAbort);
        // A SIGKILLed tree reports no code; map signals to shell convention.
        const exitCode = timedOut
          ? 124
          : (code ?? (child.signalCode ? 128 + (os.constants.signals[child.signalCode] ?? 0) : 1));
        resolve({
          exitCode,
          stdout: decodeChunks(stdoutChunks),
          stderr: decodeChunks(stderrChunks),
          timedOut,
        });
      });
    });
  }
}

/** Keeps the exit-code sentence stable for the settings translation, and
 * appends the last stderr line so the next 126 is not an opaque code. */
export function selfTestFailureReason(exitCode: number | null, stderr: string): string {
  const base = `沙箱自检命令失败（退出码 ${exitCode}）`;
  const detail = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .at(-1);
  if (detail === undefined) return base;
  return `${base}：${detail.slice(0, 240)}`;
}

/** Concatenates the raw chunks and decodes them once as UTF-8. */
function decodeChunks(chunks: Buffer[]): string {
  return Buffer.concat(chunks).toString('utf8');
}
