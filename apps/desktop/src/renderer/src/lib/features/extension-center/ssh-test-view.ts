import type { SshErrorCode } from '@kepcup/shared';
import type { MessageKey } from '../../i18n/locales/zh-CN';

/**
 * 扩展中心「测试连接 / 指纹确认」的纯展示逻辑（D152 Phase 2B，65 号文档 §6.3 / §7.4 /
 * §9.5）。
 *
 * 这里只做「RPC 结果 → 界面状态」的映射，不发请求、不缓存 key、不做信任决策：
 * - 状态机由 core 的 `ssh.hosts.test` 输出驱动（`unverified` / `host_key_mismatch` /
 *   `ready` / `auth_failed` / `error`）；
 * - `canTrust` / `canReplace` 只是「是否展示按钮」的开关，真正的信任只在用户点击后由
 *   `ssh.hosts.trustKey` / `replaceKey` 完成（core 会重新探测后再落库）；
 * - 传给 UI 的只有 key type + SHA256 指纹，共享契约本身不含密钥内容。
 */

export type SshTestState = 'ready' | 'unverified' | 'mismatch' | 'auth_failed' | 'error';

/** 探测到的 key（key type + 指纹）；与 `SshHostProbeKey` 结构一致，便于单测构造。 */
export interface SshTestProbeKeyView {
  keyType: string;
  fingerprintSha256: string;
}

export interface SshTestMismatchLike {
  expected?: readonly SshTestProbeKeyView[];
  presented?: readonly SshTestProbeKeyView[];
}

/** 失败发生在跳板链上时，标明是哪一跳（不是最终主机自己的 key / pin 失败）。 */
export interface SshTestFailedHopView {
  hostId: string;
  label: string;
}

/**
 * `SshHostTestOutput` 的结构化子集：字段都可缺省，未知 / 未来状态按错误处理。真实
 * RPC 输出可以直接传入（结构兼容）。
 */
export interface SshTestResultLike {
  status?: string;
  presentedKeys?: readonly SshTestProbeKeyView[];
  needsHostKey?: boolean;
  mismatch?: SshTestMismatchLike;
  failedHop?: SshTestFailedHopView;
  errorCode?: string;
}

export interface SshTestView {
  state: SshTestState;
  /** 首次信任入口：只在 `unverified` 时为 true（不自动信任）。 */
  canTrust: boolean;
  /** 显式替换入口：只在 `mismatch` 时为 true（同样必须用户点击）。 */
  canReplace: boolean;
  /** 本次探测到的 key（mismatch 时取 `mismatch.presented`）。 */
  presentedKeys: readonly SshTestProbeKeyView[];
  /** 已 pin 的旧 key（只有 mismatch 才有；其它状态为空）。 */
  expectedKeys: readonly SshTestProbeKeyView[];
  /** 跳板链失败时的失败跳点；存在时状态固定为 error，不可信任 / 替换最终主机。 */
  failedHop?: SshTestFailedHopView;
  /** 设计 §7.4 的稳定错误码；没有时省略。 */
  errorCode?: string;
}

/**
 * `ssh.hosts.test` 结果 → 界面状态（设计 §6.3 状态机）：
 *
 * 1. `status==='host_key_mismatch'` 或带 `mismatch` → `mismatch`（只能显式替换）；
 * 2. `status==='unverified'` 或 `needsHostKey` → `unverified`（可首次信任）；
 * 3. `status==='ready'` → `ready`（主机已验证且认证通过）；
 * 4. `status==='auth_failed'` → `auth_failed`（host key 仍可信，不提供 trust / replace）；
 * 5. 其它（`connecting` / `forbidden` / `error` / 未知）→ `error`。
 *
 * **mismatch 优先于 `needsHostKey`**：不匹配是更高风险状态（可能中间人），即使输出同时
 * 声称 key 未 pin，也只能走显式替换，不能提供「首次信任」入口。`needsHostKey` 仍优先于
 * `ready` / `auth_failed`：key 尚未 pin 时认证结果没有意义（`auth_failed` + `needsHostKey`
 * 按 `unverified` 处理，让用户先完成指纹确认）。
 * `mismatch.presented` / `mismatch.expected` 是展示的权威来源，`presented` 为空时回退
 * 顶层 `presentedKeys`（按 length 判断，空数组不覆盖顶层）。
 */
export function sshTestView(result: SshTestResultLike): SshTestView {
  const presentedKeys = result.presentedKeys ?? [];
  const mismatch = result.mismatch;
  const presentedFromMismatch = mismatch?.presented;
  const mismatchPresented =
    presentedFromMismatch !== undefined && presentedFromMismatch.length > 0
      ? presentedFromMismatch
      : presentedKeys;
  const expectedKeys = mismatch?.expected ?? [];
  const errorCode = result.errorCode;

  // 跳板失败不是最终主机的 key / pin 失败：core 只回失败跳点，不把跳板 key 放进
  // presentedKeys / mismatch；这里也必须先于 unverified / mismatch 分支返回，
  // 绝不向最终主机面板提供信任 / 替换按钮。
  if (result.failedHop !== undefined) {
    return withErrorCode(
      {
        state: 'error',
        canTrust: false,
        canReplace: false,
        presentedKeys: [],
        expectedKeys: [],
        failedHop: result.failedHop,
      },
      errorCode,
    );
  }

  if (result.status === 'host_key_mismatch' || mismatch !== undefined) {
    return withErrorCode(
      {
        state: 'mismatch',
        canTrust: false,
        canReplace: true,
        presentedKeys: mismatchPresented,
        expectedKeys,
      },
      errorCode,
    );
  }

  if (result.status === 'unverified' || result.needsHostKey === true) {
    return withErrorCode(
      {
        state: 'unverified',
        canTrust: true,
        canReplace: false,
        presentedKeys,
        expectedKeys: [],
      },
      errorCode,
    );
  }

  if (result.status === 'ready') {
    return withErrorCode(
      {
        state: 'ready',
        canTrust: false,
        canReplace: false,
        presentedKeys,
        expectedKeys: [],
      },
      errorCode,
    );
  }

  if (result.status === 'auth_failed') {
    return withErrorCode(
      {
        state: 'auth_failed',
        canTrust: false,
        canReplace: false,
        presentedKeys,
        expectedKeys: [],
      },
      errorCode,
    );
  }

  return withErrorCode(
    {
      state: 'error',
      canTrust: false,
      canReplace: false,
      presentedKeys,
      expectedKeys,
    },
    errorCode,
  );
}

function withErrorCode(
  view: Omit<SshTestView, 'errorCode'>,
  errorCode: string | undefined,
): SshTestView {
  return errorCode === undefined ? view : { ...view, errorCode };
}

/**
 * 稳定错误码 → `ssh.error.*` 文案 key。设计 §7.4 的 19 个码全部覆盖；未知码返回
 * `null`，调用方回退原码或安全文案（不把自由字符串拼进界面文案）。
 */
const SSH_ERROR_TEXT_KEYS: Readonly<Record<SshErrorCode, MessageKey>> = {
  SSH_UNSUPPORTED_HOST: 'ssh.error.unsupportedHost',
  SSH_HOST_UNKNOWN: 'ssh.error.hostUnknown',
  SSH_HOST_FORBIDDEN: 'ssh.error.hostForbidden',
  SSH_HOST_UNVERIFIED: 'ssh.error.hostUnverified',
  SSH_HOST_KEY_MISMATCH: 'ssh.error.hostKeyMismatch',
  SSH_AUTH_FAILED: 'ssh.error.authFailed',
  SSH_CONNECT_FAILED: 'ssh.error.connectFailed',
  SSH_NETWORK_DISABLED: 'ssh.error.networkDisabled',
  SSH_TIMEOUT: 'ssh.error.timeout',
  SSH_OUTPUT_LIMIT: 'ssh.error.outputLimit',
  SSH_COMMAND_TOO_LONG: 'ssh.error.commandTooLong',
  SSH_SECRET_IN_COMMAND: 'ssh.error.secretInCommand',
  SSH_FENCE: 'ssh.error.fence',
  SSH_APPROVAL_TIMEOUT: 'ssh.error.approvalTimeout',
  SSH_GRANT_INVALID: 'ssh.error.grantInvalid',
  SSH_JUMP_INVALID: 'ssh.error.jumpInvalid',
  SSH_JUMP_NOT_SUPPORTED: 'ssh.error.jumpNotSupported',
  SSH_HOST_IN_USE_AS_JUMP: 'ssh.error.hostInUseAsJump',
  SSH_KEY_INVALID: 'ssh.error.keyInvalid',
};

export function sshTestErrorTextKey(code: string | null | undefined): MessageKey | null {
  if (code === null || code === undefined) return null;
  return SSH_ERROR_TEXT_KEYS[code as SshErrorCode] ?? null;
}

/** 已 pin key 的来源（`user_pin` / `user_replaced`）→ 文案 key；未知值返回 null。 */
export function sshKeySourceLabelKey(source: string | null | undefined): MessageKey | null {
  switch (source) {
    case 'user_pin':
      return 'ssh.test.source.userPin';
    case 'user_replaced':
      return 'ssh.test.source.userReplaced';
    default:
      return null;
  }
}

export type SshAuthFailedTextKey = 'ssh.test.authFailed' | 'ssh.test.authFailedNoKey';

/**
 * 认证失败文案：只有确实展示过 presented key 时才能说「主机密钥已验证」；没有 key 时
 * 用「未能完成主机密钥校验」的防御文案，避免误导用户。
 */
export function sshAuthFailedTextKey(presentedKeyCount: number): SshAuthFailedTextKey {
  return presentedKeyCount > 0 ? 'ssh.test.authFailed' : 'ssh.test.authFailedNoKey';
}

/**
 * `ssh.hosts.trustKey` / `ssh.hosts.replaceKey` 的载荷：**只有** hostId + keyType +
 * SHA256 指纹。core 会重新探测后自行落库；UI 不提交公钥 / 私钥 / 密码，也不做任何
 * 自动信任。把构造收敛到这里，测试可以锁住「载荷永不夹带密钥材料」。
 */
export interface SshHostKeyConfirmPayload {
  hostId: string;
  keyType: string;
  fingerprintSha256: string;
}

export function sshHostKeyConfirmPayload(
  hostId: string,
  key: SshTestProbeKeyView,
): SshHostKeyConfirmPayload {
  return {
    hostId,
    keyType: key.keyType,
    fingerprintSha256: key.fingerprintSha256,
  };
}
