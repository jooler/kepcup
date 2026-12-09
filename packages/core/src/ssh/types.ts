/**
 * SSH 运维内部类型（D152，docs/design/65-ssh-ops.md §6.3 / §7）。
 *
 * 这里只放 core 进程内的形状：**没有任何密钥材料**进入事件 / 日志 / RPC。host key
 * 的 `publicKey` 字段只用于 core 探测后自己落 `ssh_known_hosts`，不经过 shared 契约；
 * 私钥 / 密码 / passphrase 只在 broker 建连路径短时从 `SecretsService` 取出，绝不进
 * 这些结构。
 */

import type { SshHostStatus } from '@kepcup/shared';

/**
 * 一次握手呈现的主机密钥（不认证、不发送凭据即可获得）。
 *
 * `publicKey` 是 RFC 4253 的 key blob（base64 编码前的原始字节），只供
 * `ssh_known_hosts.public_key` 落库；展示 / RPC 只用 keyType + fingerprint。
 */
export interface SshPresentedHostKey {
  keyType: string;
  /** `SHA256:<base64>`（OpenSSH 展示格式，去掉 base64 的 `=` 填充）。 */
  fingerprintSha256: string;
  /** base64 的 key blob；**只在本进程内使用，不写日志 / 事件 / RPC**。 */
  publicKey: string;
}

/** `ssh.hosts.test` 的探测结论（key 校验 + 认证结果）。 */
export interface SshProbeOutcome {
  status: SshHostStatus;
  presentedKeys: SshPresentedHostKey[];
  needsHostKey: boolean;
  expectedKeys?: SshPresentedHostKey[];
  errorCode?: string;
}

/**
 * One expected jump hop: the identity fields that decide where the tunnel goes.
 * Matching by id alone would let an edit of the jump's address / user slip past
 * a live session or an in-flight handshake (`ssh_hosts.id` is stable).
 */
export interface SshExpectedChainHop {
  hostId: string;
  host: string;
  port: number;
  username: string;
}

/** `SshBroker.exec` 的可选参数（Phase 3 的工具网关传入）。 */
export interface SshExecOptions {
  /** 默认 `SSH_EXEC_DEFAULT_TIMEOUT_MS`，宿主钳到上限。 */
  timeoutMs?: number;
  /** 绝对 POSIX 路径；`cd <quoted> &&` 前缀。 */
  cwd?: string;
  /** 运行取消（Phase 3 任务中断 / 用户取消）。 */
  signal?: AbortSignal;
  /**
   * D152 Phase 5C：stdout / stderr 的实时片段（每个 data chunk 一次，原始文本）。
   * **不改变**收集 / 输出上限 / 截断语义；回调抛错会被吞掉，绝不影响执行。
   * broker 不做脱敏——唯一调用方 `SshExecService.exec` 先在回调里过
   * `SecretsService.redact` 再转发给活动行（设计 §8.5 的顺序要求）。
   *
   * Best-effort（P2，已知限制）：redact 按 chunk 进行，本机已知 secret 若恰好跨
   * chunk 边界可能短暂出现在活动行；回调必须同步（异步拒绝不会被等待 / 捕获）。
   * 最终结果始终对整段输出 redact，以收集结果为准。
   */
  onOutput?: (chunk: string) => void;
  /**
   * D152 5A 复审 P1/P2: the jump chain (connection order, identities included)
   * the approval / recheck was based on; empty = direct. The broker compares it
   * against the current `ssh_host_jumps` rows — and the live session's own
   * chain — before reusing or opening a connection, and refuses with
   * `SSH_GRANT_INVALID` on any mismatch, so a chain rewritten (or a jump host
   * re-addressed under the same id) mid-flight can never run on a stale route.
   */
  expectedChain?: readonly SshExpectedChainHop[];
}

/** 一次 exec 的成功结果（失败是稳定错误码的 `AppError`）。 */
export interface SshExecResult {
  stdout: string;
  stderr: string;
  /** 远端 exit code；进程被信号结束时为 null。 */
  code: number | null;
  signal: string | null;
  durationMs: number;
  /** 达到 `SSH_OUTPUT_MAX_BYTES` 即销毁 channel（成功路径恒为 false）。 */
  truncated: boolean;
}
