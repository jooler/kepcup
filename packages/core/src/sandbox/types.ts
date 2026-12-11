/** Sandbox interfaces (docs/dev/02-architecture.md "沙箱"). srt details stay
 * inside backend-srt.ts; other modules must not import srt directly. All
 * wsl.exe details stay inside sandbox/wsl/ (docs/dev/phases/P12 任务书注意
 * 事项); backend-wsl.ts and the container backends only see those modules. */

export type SandboxBackendKind = 'srt' | 'wsl' | 'lima' | 'podman' | 'none';

/**
 * Why an enhanced backend (Lima/Podman) is unavailable. The settings page
 * must not call a missing VM "未安装": the distinction between the CLI being
 * absent and the backend being installed but not ready is user-visible.
 */
export type SandboxUnavailableState =
  | 'cli_missing'
  | 'instance_missing'
  | 'instance_stopped'
  | 'instance_unprovisioned';

export interface SandboxAvailability {
  backend: SandboxBackendKind;
  available: boolean;
  /** Localized reason when unavailable. */
  reason?: string;
  /** Localized repair hint, e.g. a sudo command to run. */
  fixHint?: string;
  /** Structured unavailable state (enhanced backends only). */
  state?: SandboxUnavailableState;
}

export type NetworkMode = 'none' | 'allowlist' | 'open';

export interface SandboxNetworkPolicy {
  mode: NetworkMode;
  /** Domains reachable in `allowlist` mode; ignored otherwise. */
  allowDomains: string[];
  /**
   * Conversation bound to a workdir: the sandbox may listen on and reach
   * localhost ports (dev servers, docs/design/10-sandbox.md "网络").
   */
  allowLocalhost?: boolean;
  /** Inclusive port ranges reachable on localhost; undefined = unrestricted. */
  allowedPorts?: Array<[number, number]>;
}

export interface SandboxPolicy {
  /** Readable and writable directories (workspace, app caches, temp). */
  readWrite: string[];
  /** Read-only directories (system + toolchain). */
  readOnly: string[];
  /** Never readable (data home, sensitive locations). */
  denyRead: string[];
  /**
   * Never writable even where an allowWrite directory covers the path
   * (D154: the Bot Home's built-in protect names, `.env` / `*.pem` / …).
   */
  denyWrite?: string[];
  network: SandboxNetworkPolicy;
  /** Environment for the sandboxed command (cache dirs etc.). */
  env: Record<string, string>;
}

export interface SandboxExecRequest {
  command: string;
  cwd: string;
  policy: SandboxPolicy;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Merged stdout/stderr streaming for progress display. */
  onOutput?: (chunk: string) => void;
}

export interface SandboxViolation {
  line: string;
  command?: string;
}

export interface SandboxExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** True when the command was killed after timeoutMs. */
  timedOut: boolean;
  violations: SandboxViolation[];
}

export interface SandboxBackend {
  kind: SandboxBackendKind;
  /** `force` re-runs the detection instead of returning the cached verdict. */
  probe(force?: boolean): Promise<SandboxAvailability>;
  /**
   * 最近一次 `probe` 写入的可用性。还没检测过为 null。
   * 同步返回缓存，不重新探测。
   */
  lastAvailability(): SandboxAvailability | null;
  exec(req: SandboxExecRequest): Promise<SandboxExecResult>;
  /**
   * Drop the cached probe. The next `probe` re-detects. Used after a
   * background Podman image import so a stale "image missing" verdict
   * does not keep enhanced commands unavailable.
   */
  invalidate?(): void;
}

/** Backend that never runs anything (unsupported platform / disabled). */
export class UnavailableSandboxBackend implements SandboxBackend {
  readonly kind: SandboxBackendKind = 'none';
  readonly #availability: SandboxAvailability;

  constructor(reason: string) {
    this.#availability = { backend: 'none', available: false, reason };
  }

  probe(): Promise<SandboxAvailability> {
    return Promise.resolve(this.#availability);
  }

  lastAvailability(): SandboxAvailability | null {
    return this.#availability;
  }

  exec(): Promise<SandboxExecResult> {
    return Promise.reject(new Error('SANDBOX_UNAVAILABLE'));
  }
}
