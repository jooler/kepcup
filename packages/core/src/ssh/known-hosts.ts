import { createHash } from 'node:crypto';
import ssh2 from 'ssh2';
import { AppError, type SshHostKeySource, type SshHostKeySummary } from '@kepcup/shared';
import type { Database } from '../data/types.js';
import type { SshHostsService } from '../domain/ssh-hosts.js';
import { SshHostsStore } from '../domain/ssh-hosts.js';
import type { Clock } from '../infra/clock.js';
import type { SshPresentedHostKey } from './types.js';

/**
 * Host key 信任（D152，docs/design/65-ssh-ops.md §4.4 / §6.3 / §9.5）。
 *
 * 不读写用户 `~/.ssh/known_hosts`；信任只发生在设置页显式操作后。两条铁律：
 *
 * 1. **未 pin 不认证**：`verify` 只做比较，真正的“不发送凭据”由 broker 的
 *    `hostVerifier` 在认证前返回 false 保证。
 * 2. **信任根来自 core 重新探测**：`trust` 不接收 publicKey，必须重新握手拿到
 *    presented key，核对 keyType + 指纹与用户在 UI 确认的一致后才落库。
 *
 * 指纹格式为 OpenSSH 展示格式 `SHA256:<base64>`（`=` 填充去掉）。ssh2 1.17 的
 * `ParsedKey` 没有 `getFingerprint()`，这里按 RFC 4716 / OpenSSH 规则自己算。
 */

// --- pure helpers ------------------------------------------------------------------

/** 规范化 `host:port`：小写主机名；IPv6（含 `:`）用 `[addr]:port`（§4.4）。 */
export function hostPortKey(host: string, port: number): string {
  const normalized = host.trim().toLowerCase();
  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    return `${normalized}:${port}`;
  }
  if (normalized.includes(':')) {
    return `[${normalized}]:${port}`;
  }
  return `${normalized}:${port}`;
}

/** OpenSSH SHA256 指纹：`SHA256:` + base64(sha256(key blob))，去掉 `=` 填充。 */
export function sha256Fingerprint(publicKeyBlob: Buffer): string {
  const digest = createHash('sha256').update(publicKeyBlob).digest('base64');
  return `SHA256:${digest.replace(/=+$/, '')}`;
}

/**
 * 解析一次握手的 host key blob（不认证、不联网）。`publicKey` 只在 core 内用于
 * 落 `ssh_known_hosts`，绝不进展示 / 日志 / 事件。
 */
export function describePresentedHostKey(keyBlob: Buffer): SshPresentedHostKey {
  let parsed: ReturnType<typeof ssh2.utils.parseKey>;
  try {
    parsed = ssh2.utils.parseKey(keyBlob);
  } catch {
    throw new AppError('SSH_KEY_INVALID', '无法解析主机密钥');
  }
  if (parsed instanceof Error || Array.isArray(parsed)) {
    throw new AppError('SSH_KEY_INVALID', '无法解析主机密钥');
  }
  const publicKeyBlob = parsed.getPublicSSH();
  return {
    keyType: parsed.type,
    fingerprintSha256: sha256Fingerprint(publicKeyBlob),
    publicKey: publicKeyBlob.toString('base64'),
  };
}

/** 展示 / 比较用的投影（绝不含 publicKey）。 */
export function presentedKeySummary(key: SshPresentedHostKey): {
  keyType: string;
  fingerprintSha256: string;
} {
  return { keyType: key.keyType, fingerprintSha256: key.fingerprintSha256 };
}

// --- verify results ----------------------------------------------------------------

export type SshKnownHostsVerifyResult =
  | { ok: true; keyType: string; fingerprintSha256: string }
  | {
      ok: false;
      reason: 'unverified' | 'mismatch';
      presented: { keyType: string; fingerprintSha256: string };
      /** Pinned keys of this `host:port`; empty when nothing is pinned yet. */
      expected: Array<{ keyType: string; fingerprintSha256: string }>;
    };

// --- service -----------------------------------------------------------------------

export interface SshKnownHostsDeps {
  db: Database;
  clock: Clock;
  /** Live host row (address / soft-delete) lookup. */
  hosts: SshHostsService;
  /**
   * Core 重新探测 presented key（broker 的无认证握手），trust 用它做信任根。
   * 不认证、不发凭据。
   */
  probePresentedKey: (hostId: string) => Promise<SshPresentedHostKey>;
  /** 信任 / 替换后断开该 host 的旧会话（旧 pin 下的连接不再可信）。 */
  dropSessions: (hostId: string) => Promise<void>;
  audit?: { recordSystem(action: string, detail: Record<string, unknown>): unknown } | undefined;
}

export class SshKnownHostsService {
  readonly #deps: SshKnownHostsDeps;
  readonly #store: SshHostsStore;

  constructor(deps: SshKnownHostsDeps) {
    this.#deps = deps;
    this.#store = new SshHostsStore(deps.db);
  }

  /** Pinned keys of one host,展示投影（无 publicKey），按 key_type 排序。 */
  async list(hostId: string): Promise<SshHostKeySummary[]> {
    const host = await this.#requireLiveHost(hostId);
    return await this.#store.listKeys(host.id);
  }

  /**
   * 比较 presented key 与该 host 当前 `host:port` 的 pin（§4.4）：
   *
   * - 任一已 pin 行的 key type + 指纹匹配 → ok；
   * - 有 pin 但无匹配（含“同 host:port 新增未 pin 的 key type”）→ mismatch；
   * - 没有 pin → unverified（首次信任只能在设置页发生）。
   */
  async verify(hostId: string, presentedKeyBlob: Buffer): Promise<SshKnownHostsVerifyResult> {
    const host = await this.#requireLiveHost(hostId);
    const presented = describePresentedHostKey(presentedKeyBlob);
    const address = hostPortKey(host.host, host.port);
    const rows = await this.#store.keysForAddress(host.id, address);
    if (rows.length === 0) {
      return {
        ok: false,
        reason: 'unverified',
        presented: presentedKeySummary(presented),
        expected: [],
      };
    }
    const matched = rows.some(
      (row) =>
        row.keyType === presented.keyType && row.fingerprintSha256 === presented.fingerprintSha256,
    );
    if (matched) {
      return {
        ok: true,
        keyType: presented.keyType,
        fingerprintSha256: presented.fingerprintSha256,
      };
    }
    return {
      ok: false,
      reason: 'mismatch',
      presented: presentedKeySummary(presented),
      expected: rows.map((row) => ({
        keyType: row.keyType,
        fingerprintSha256: row.fingerprintSha256,
      })),
    };
  }

  /**
   * 落一条用户确认过的 pin。**重新探测**是本方法的安全核心：渲染层只提交
   * keyType + 指纹，core 自己再握一次手拿到 presented key，核对一致后才写
   * `ssh_known_hosts`（信任根不能来自客户端提交的字符串）。
   *
   * - `user_pin`：upsert 该 key type，保留同地址其它算法；
   * - `user_replaced`：删除同地址全部旧行（含其它算法），再写 presented 行。
   */
  async trust(
    hostId: string,
    expected: { keyType: string; fingerprintSha256: string },
    source: SshHostKeySource,
  ): Promise<void> {
    const host = await this.#requireLiveHost(hostId);
    const presented = await this.#deps.probePresentedKey(host.id);
    const address = hostPortKey(host.host, host.port);
    if (
      presented.keyType !== expected.keyType ||
      presented.fingerprintSha256 !== expected.fingerprintSha256
    ) {
      await this.#audit('ssh_host_key_mismatch', {
        hostId: host.id,
        hostPortKey: address,
        expected: {
          keyType: expected.keyType,
          fingerprintSha256: expected.fingerprintSha256,
        },
        presented: presentedKeySummary(presented),
      });
      throw new AppError(
        'SSH_HOST_KEY_MISMATCH',
        '主机当前呈现的密钥与确认的指纹不一致，请重新测试连接',
      );
    }
    const now = this.#deps.clock.now();
    if (source === 'user_pin') {
      // A pin must not silently overwrite a different key of the SAME type at the same
      // address: that is exactly the re-key / MITM shape and needs the explicit
      // replaceKey flow (`user_replaced`).
      const existing = await this.#store.keysForAddress(host.id, address);
      if (
        existing.some(
          (row) =>
            row.keyType === presented.keyType &&
            row.fingerprintSha256 !== presented.fingerprintSha256,
        )
      ) {
        await this.#audit('ssh_host_key_mismatch', {
          hostId: host.id,
          hostPortKey: address,
          expected: existing
            .filter((row) => row.keyType === presented.keyType)
            .map((row) => ({
              keyType: row.keyType,
              fingerprintSha256: row.fingerprintSha256,
            })),
          presented: presentedKeySummary(presented),
          source,
        });
        throw new AppError(
          'SSH_HOST_KEY_MISMATCH',
          '该主机已有同类型密钥的信任记录，请使用「替换并信任」',
        );
      }
    }
    if (source === 'user_replaced') {
      await this.#store.deleteKeysForAddress(host.id, address);
    }
    await this.#store.upsertKey({
      hostId: host.id,
      hostPortKey: address,
      keyType: presented.keyType,
      fingerprintSha256: presented.fingerprintSha256,
      publicKey: presented.publicKey,
      source,
      now,
    });
    await this.#store.setVerifiedAt(host.id, now);
    // D152 5A 复审 P2: the trust root changed. Bump the connection generation so
    // a handshake that is still in flight (against the old pin / no pin) is
    // abandoned after ready, then drop live sessions — including sessions that
    // only go THROUGH this host as a jump (broker.disconnectHost checks chain ids).
    this.#deps.hosts.bumpRevision(host.id);
    await this.#deps.dropSessions(host.id);
    await this.#audit(source === 'user_pin' ? 'ssh_host_trusted' : 'ssh_host_key_replaced', {
      hostId: host.id,
      hostPortKey: address,
      keyType: presented.keyType,
      fingerprintSha256: presented.fingerprintSha256,
      source,
    });
  }

  /** Host 身份变更 / 删除：清掉该 host 的全部 pin（调用方负责 verified_at）。 */
  async deleteForHost(hostId: string): Promise<void> {
    await this.#store.deleteKeys(hostId);
  }

  async #requireLiveHost(hostId: string) {
    const host = await this.#deps.hosts.get(hostId);
    if (host === null) throw new AppError('SSH_HOST_UNKNOWN', 'SSH 主机不存在或已删除');
    return host;
  }

  async #audit(action: string, detail: Record<string, unknown>): Promise<void> {
    try {
      await this.#deps.audit?.recordSystem(action, detail);
    } catch {
      // Audit must never break the trust flow; failures stay out of the key path.
    }
  }
}
