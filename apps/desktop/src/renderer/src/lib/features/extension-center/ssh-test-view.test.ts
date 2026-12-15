import { describe, expect, it } from 'vitest';
import { SSH_ERROR_CODES } from '@kepcup/shared';
import {
  sshAuthFailedTextKey,
  sshHostKeyConfirmPayload,
  sshKeySourceLabelKey,
  sshTestErrorTextKey,
  sshTestView,
  type SshTestProbeKeyView,
} from './ssh-test-view';

function probe(keyType: string, fingerprintSha256: string): SshTestProbeKeyView {
  return { keyType, fingerprintSha256 };
}

const ED25519 = probe('ssh-ed25519', 'SHA256:AAAABBBBCCCCDDDD');
const RSA = probe('ssh-rsa', 'SHA256:EEEEFFFFGGGGHHHH');

describe('sshTestView', () => {
  it('未信任（status=unverified + needsHostKey）：可首次信任，不可替换', () => {
    const view = sshTestView({
      status: 'unverified',
      presentedKeys: [ED25519],
      needsHostKey: true,
      errorCode: 'SSH_HOST_UNVERIFIED',
    });
    expect(view).toEqual({
      state: 'unverified',
      canTrust: true,
      canReplace: false,
      presentedKeys: [ED25519],
      expectedKeys: [],
      errorCode: 'SSH_HOST_UNVERIFIED',
    });
  });

  it('needsHostKey 单独为真也按未信任处理（不依赖 status）', () => {
    const view = sshTestView({ status: 'ready', needsHostKey: true, presentedKeys: [ED25519] });
    expect(view.state).toBe('unverified');
    expect(view.canTrust).toBe(true);
    expect(view.canReplace).toBe(false);
    expect(view.presentedKeys).toEqual([ED25519]);
  });

  it('未信任但没有 pin 列表：expectedKeys 为空，presented 原样保留', () => {
    const view = sshTestView({
      status: 'unverified',
      presentedKeys: [ED25519, RSA],
      needsHostKey: true,
    });
    expect(view.presentedKeys).toEqual([ED25519, RSA]);
    expect(view.expectedKeys).toEqual([]);
  });

  it('指纹不匹配：展示旧 / 新指纹，只能显式替换', () => {
    const view = sshTestView({
      status: 'host_key_mismatch',
      presentedKeys: [ED25519],
      needsHostKey: false,
      mismatch: { expected: [RSA], presented: [ED25519] },
      errorCode: 'SSH_HOST_KEY_MISMATCH',
    });
    expect(view).toEqual({
      state: 'mismatch',
      canTrust: false,
      canReplace: true,
      presentedKeys: [ED25519],
      expectedKeys: [RSA],
      errorCode: 'SSH_HOST_KEY_MISMATCH',
    });
  });

  it('有 mismatch 对象但 status 是 error：仍按指纹不匹配处理', () => {
    const view = sshTestView({
      status: 'error',
      mismatch: { expected: [RSA], presented: [ED25519] },
    });
    expect(view.state).toBe('mismatch');
    expect(view.canReplace).toBe(true);
    expect(view.canTrust).toBe(false);
  });

  it('status=host_key_mismatch 但没有 mismatch 对象：presented 回退顶层，expected 为空', () => {
    const view = sshTestView({ status: 'host_key_mismatch', presentedKeys: [ED25519] });
    expect(view.state).toBe('mismatch');
    expect(view.canReplace).toBe(true);
    expect(view.presentedKeys).toEqual([ED25519]);
    expect(view.expectedKeys).toEqual([]);
  });

  it('mismatch.presented 优先于顶层 presentedKeys（展示权威来源）', () => {
    const view = sshTestView({
      status: 'host_key_mismatch',
      presentedKeys: [RSA],
      mismatch: { expected: [RSA], presented: [ED25519] },
    });
    expect(view.presentedKeys).toEqual([ED25519]);
    expect(view.expectedKeys).toEqual([RSA]);
  });

  it('mismatch.presented 为空数组时回退顶层 presentedKeys（按 length 判断）', () => {
    const view = sshTestView({
      status: 'host_key_mismatch',
      presentedKeys: [ED25519],
      mismatch: { expected: [RSA], presented: [] },
    });
    expect(view.state).toBe('mismatch');
    expect(view.presentedKeys).toEqual([ED25519]);
    expect(view.expectedKeys).toEqual([RSA]);
  });

  it('needsHostKey + mismatch 同时出现：mismatch 优先，只能显式替换', () => {
    const view = sshTestView({
      status: 'error',
      needsHostKey: true,
      presentedKeys: [ED25519],
      mismatch: { expected: [RSA], presented: [ED25519] },
    });
    expect(view.state).toBe('mismatch');
    expect(view.canTrust).toBe(false);
    expect(view.canReplace).toBe(true);
    expect(view.expectedKeys).toEqual([RSA]);
  });

  it('auth_failed + needsHostKey 冲突：先按未信任处理，让用户完成指纹确认', () => {
    const view = sshTestView({
      status: 'auth_failed',
      needsHostKey: true,
      presentedKeys: [ED25519],
      errorCode: 'SSH_AUTH_FAILED',
    });
    expect(view.state).toBe('unverified');
    expect(view.canTrust).toBe(true);
    expect(view.canReplace).toBe(false);
    expect(view.presentedKeys).toEqual([ED25519]);
  });

  it('认证成功：ready，不再提供信任 / 替换', () => {
    const view = sshTestView({
      status: 'ready',
      presentedKeys: [ED25519],
      needsHostKey: false,
    });
    expect(view).toEqual({
      state: 'ready',
      canTrust: false,
      canReplace: false,
      presentedKeys: [ED25519],
      expectedKeys: [],
    });
  });

  it('认证失败：auth_failed；host key 仍可信，不提供信任 / 替换', () => {
    const view = sshTestView({
      status: 'auth_failed',
      presentedKeys: [ED25519],
      errorCode: 'SSH_AUTH_FAILED',
    });
    expect(view.state).toBe('auth_failed');
    expect(view.canTrust).toBe(false);
    expect(view.canReplace).toBe(false);
    expect(view.errorCode).toBe('SSH_AUTH_FAILED');
  });

  it('跳板失败：即使 status 是 unverified 或带 mismatch，也只能按 error 展示，不可信任 / 替换最终主机', () => {
    for (const result of [
      {
        status: 'unverified',
        presentedKeys: [ED25519],
        needsHostKey: true,
        failedHop: { hostId: 'ssh_jump', label: '跳板机' },
        errorCode: 'SSH_HOST_UNVERIFIED',
      },
      {
        status: 'host_key_mismatch',
        presentedKeys: [ED25519],
        mismatch: { expected: [RSA], presented: [ED25519] },
        failedHop: { hostId: 'ssh_jump', label: '跳板机' },
        errorCode: 'SSH_HOST_KEY_MISMATCH',
      },
    ]) {
      const view = sshTestView(result);
      expect(view.state).toBe('error');
      expect(view.canTrust).toBe(false);
      expect(view.canReplace).toBe(false);
      expect(view.presentedKeys).toEqual([]);
      expect(view.expectedKeys).toEqual([]);
      expect(view.failedHop).toEqual({ hostId: 'ssh_jump', label: '跳板机' });
      expect(view.errorCode).toBe(result.errorCode);
    }
  });

  it('其它状态（forbidden / connecting / error）统一按 error 处理', () => {
    for (const status of ['forbidden', 'connecting', 'verifying_host_key', 'error']) {
      const view = sshTestView({ status, errorCode: 'SSH_CONNECT_FAILED' });
      expect(view.state, status).toBe('error');
      expect(view.canTrust, status).toBe(false);
      expect(view.canReplace, status).toBe(false);
    }
  });

  it('没有 status 的未知结果按 error 处理', () => {
    const view = sshTestView({});
    expect(view.state).toBe('error');
    expect(view.canTrust).toBe(false);
    expect(view.canReplace).toBe(false);
    expect(view.presentedKeys).toEqual([]);
    expect(view.expectedKeys).toEqual([]);
  });
});

describe('sshTestErrorTextKey', () => {
  it('设计 §7.4 的 19 个稳定错误码全部映射到 ssh.error.*', () => {
    expect(SSH_ERROR_CODES).toHaveLength(19);
    for (const code of SSH_ERROR_CODES) {
      const key = sshTestErrorTextKey(code);
      expect(key, code).not.toBeNull();
      expect(key, code).toMatch(/^ssh\.error\./);
    }
  });

  it('未知码 / 空值返回 null（调用方回退原码或安全文案）', () => {
    expect(sshTestErrorTextKey('SSH_NOT_A_REAL_CODE')).toBeNull();
    expect(sshTestErrorTextKey('')).toBeNull();
    expect(sshTestErrorTextKey(undefined)).toBeNull();
    expect(sshTestErrorTextKey(null)).toBeNull();
  });
});

describe('sshKeySourceLabelKey', () => {
  it('区分首次信任与用户替换', () => {
    expect(sshKeySourceLabelKey('user_pin')).toBe('ssh.test.source.userPin');
    expect(sshKeySourceLabelKey('user_replaced')).toBe('ssh.test.source.userReplaced');
  });

  it('未知来源返回 null，由调用方决定回退显示', () => {
    expect(sshKeySourceLabelKey('agent')).toBeNull();
    expect(sshKeySourceLabelKey(undefined)).toBeNull();
  });
});

describe('sshAuthFailedTextKey', () => {
  it('有 presented key 时才声称主机密钥已验证', () => {
    expect(sshAuthFailedTextKey(1)).toBe('ssh.test.authFailed');
    expect(sshAuthFailedTextKey(2)).toBe('ssh.test.authFailed');
  });

  it('没有 presented key 时使用「未能完成主机密钥校验」的防御文案', () => {
    expect(sshAuthFailedTextKey(0)).toBe('ssh.test.authFailedNoKey');
  });
});

describe('sshHostKeyConfirmPayload', () => {
  it('信任 / 替换载荷只包含 hostId、keyType 与 SHA256 指纹', () => {
    expect(sshHostKeyConfirmPayload('ssh_01', ED25519)).toEqual({
      hostId: 'ssh_01',
      keyType: 'ssh-ed25519',
      fingerprintSha256: 'SHA256:AAAABBBBCCCCDDDD',
    });
    expect(Object.keys(sshHostKeyConfirmPayload('ssh_01', ED25519)).sort()).toEqual([
      'fingerprintSha256',
      'hostId',
      'keyType',
    ]);
  });

  it('即使调用方传入额外字段也会被剥离（绝不夹带密钥材料）', () => {
    const noisyKey = {
      keyType: 'ssh-rsa',
      fingerprintSha256: 'SHA256:EEEEFFFFGGGGHHHH',
      publicKey: 'AAAAB3NzaC1yc2EAAAADAQABAAABgQ==',
      privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----',
      password: 'secret',
    };
    expect(sshHostKeyConfirmPayload('ssh_02', noisyKey)).toEqual({
      hostId: 'ssh_02',
      keyType: 'ssh-rsa',
      fingerprintSha256: 'SHA256:EEEEFFFFGGGGHHHH',
    });
  });
});
