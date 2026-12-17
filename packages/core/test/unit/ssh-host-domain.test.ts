import { describe, expect, it } from 'vitest';
import ssh2 from 'ssh2';
import type { PluginFieldValue } from '@kepcup/shared';

import {
  assertSshHostCredential,
  assertSshHostPrivateKeyUsable,
  normalizeSshHostInput,
  sshHostCleanupForChange,
  sshHostCredentialFieldOf,
  sshHostSecretSubmitted,
  sshHostSubmittedSecretsOf,
  validateSshHostPrivateKeySubmission,
  type SshHostInput,
} from '../../src/domain/ssh-hosts.js';

/**
 * D152 Phase 1A 单元测试：`ssh-host` 的规范化 / 条件必填 / 身份变更清理判定（纯函数，
 * 65 号文档 §5.3 / §6.3）。数据库与实例链路在 integration 测试里覆盖。
 */

const BASE: SshHostInput = {
  label: '生产服务器',
  host: 'deploy.example.com',
  port: 22,
  username: 'deploy',
  authMethod: 'private_key',
  defaultShell: null,
  tags: '',
  notes: '',
};

/**
 * ssh2 1.17.0 会剥掉 ed25519 公钥开头的 0x00，约 1/256 产出 parseKey 拒绝的私钥。
 * 这里丢掉这种生成结果，避免校验用例偶发失败。
 */
function usableEd25519(): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const key = ssh2.utils.generateKeyPairSync('ed25519').private;
    const parsed = ssh2.utils.parseKey(key);
    if (!(parsed instanceof Error) && !Array.isArray(parsed)) return key;
  }
  throw new Error('ssh2 连续生成了无法解析的 ed25519 私钥');
}

function usableEncryptedEd25519(passphrase: string): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const key = ssh2.utils.generateKeyPairSync('ed25519', {
      passphrase,
      cipher: 'aes256-gcm@openssh.com',
      rounds: 16,
    }).private;
    const parsed = ssh2.utils.parseKey(key, passphrase);
    if (!(parsed instanceof Error) && !Array.isArray(parsed)) return key;
  }
  throw new Error('ssh2 连续生成了无法解析的加密 ed25519 私钥');
}

describe('ssh-host domain: normalization', () => {
  it('trims text fields, defaults port 22 and empty optionals', () => {
    const input = normalizeSshHostInput(
      {
        label: '  生产  ',
        host: '  Deploy.Example.com  ',
        username: '  deploy  ',
        tags: '  a, b ',
        notes: '  备注  ',
      },
      null,
    );
    expect(input).toEqual({
      label: '生产',
      host: 'Deploy.Example.com',
      port: 22,
      username: 'deploy',
      authMethod: 'private_key',
      defaultShell: null,
      tags: 'a, b',
      notes: '备注',
    });
  });

  it('keeps the current row values for omitted keys (partial update)', () => {
    const input = normalizeSshHostInput(
      { label: '新名字', port: 2222, auth_method: 'password' },
      { ...BASE, defaultShell: '/bin/bash', tags: 'prod', notes: 'ops' },
    );
    expect(input).toEqual({
      label: '新名字',
      host: 'deploy.example.com',
      port: 2222,
      username: 'deploy',
      authMethod: 'password',
      defaultShell: '/bin/bash',
      tags: 'prod',
      notes: 'ops',
    });
  });

  it('accepts a numeric string port and rejects non-integers / out-of-range ports', () => {
    expect(normalizeSshHostInput({ port: '2200' }, BASE).port).toBe(2200);
    expect(() => normalizeSshHostInput({ port: 0 }, BASE)).toThrow(/端口/);
    expect(() => normalizeSshHostInput({ port: 65_536 }, BASE)).toThrow(/端口/);
    expect(() => normalizeSshHostInput({ port: 22.5 }, BASE)).toThrow(/端口/);
  });

  it('rejects internal whitespace / newlines in the host', () => {
    expect(() => normalizeSshHostInput({ host: 'deploy example.com' }, BASE)).toThrow(/空白/);
    expect(() => normalizeSshHostInput({ host: 'deploy\nexample.com' }, BASE)).toThrow(/空白/);
    expect(() => normalizeSshHostInput({ host: '   ' }, BASE)).toThrow(/主机地址/);
  });

  it('rejects @ in the username, empty required text and over-long values', () => {
    expect(() => normalizeSshHostInput({ username: 'deploy@example.com' }, BASE)).toThrow(/@/);
    expect(() => normalizeSshHostInput({ username: '  ' }, BASE)).toThrow(/用户名/);
    expect(() => normalizeSshHostInput({ label: '  ' }, BASE)).toThrow(/主机名称/);
    expect(() => normalizeSshHostInput({ label: 'x'.repeat(101) }, BASE)).toThrow(/过长/);
    expect(() => normalizeSshHostInput({ host: `${'a'.repeat(256)}` }, BASE)).toThrow(/过长/);
  });

  it('default_shell must be an absolute path or empty', () => {
    expect(normalizeSshHostInput({ default_shell: '  /bin/zsh ' }, BASE).defaultShell).toBe(
      '/bin/zsh',
    );
    expect(normalizeSshHostInput({ default_shell: '' }, BASE).defaultShell).toBeNull();
    expect(() => normalizeSshHostInput({ default_shell: 'bash' }, BASE)).toThrow(/绝对路径/);
  });

  it('rejects unknown auth methods and keeps the declared default', () => {
    expect(() => normalizeSshHostInput({ auth_method: 'agent' }, BASE)).toThrow(/认证方式/);
    expect(normalizeSshHostInput({}, BASE).authMethod).toBe('private_key');
  });
});

describe('ssh-host domain: conditional credentials', () => {
  const values = (patch: Record<string, PluginFieldValue>) => patch;

  it('maps the auth method to its required secret field', () => {
    expect(sshHostCredentialFieldOf('private_key')).toBe('private_key');
    expect(sshHostCredentialFieldOf('password')).toBe('password');
  });

  it('treats whitespace-only secrets as not submitted', () => {
    expect(sshHostSecretSubmitted(values({ private_key: '   ' }), 'private_key')).toBe(false);
    expect(sshHostSecretSubmitted(values({ private_key: 'KEY' }), 'private_key')).toBe(true);
  });

  it('requires a submitted or stored private key for private_key auth', async () => {
    await expect(
      assertSshHostCredential('private_key', values({}), async () => null),
    ).rejects.toThrow(/私钥/);
    await expect(
      assertSshHostCredential('private_key', values({}), async () => 'stored-key'),
    ).resolves.toBeUndefined();
    await expect(
      assertSshHostCredential('private_key', values({ private_key: 'KEY' }), async () => null),
    ).resolves.toBeUndefined();
    await expect(
      assertSshHostCredential('private_key', values({}), async () => '   '),
    ).rejects.toThrow(/私钥/);
  });

  it('requires a submitted or stored password for password auth', async () => {
    await expect(
      assertSshHostCredential('password', values({ private_key: 'KEY' }), async () => null),
    ).rejects.toThrow(/密码/);
    await expect(
      assertSshHostCredential('password', values({ password: 's3cret' }), async () => null),
    ).resolves.toBeUndefined();
    await expect(
      assertSshHostCredential('password', values({}), async () => 'stored-password'),
    ).resolves.toBeUndefined();
  });

  it('treats an explicitly cleared secret as absent (never leaves an unauthenticatable host)', async () => {
    await expect(
      assertSshHostCredential('password', values({}), async () => 'stored-password', ['password']),
    ).rejects.toThrow(/密码/);
    await expect(
      assertSshHostCredential('private_key', values({}), async () => 'stored-key', ['private_key']),
    ).rejects.toThrow(/私钥/);
    // 同一轮提交新值则通过（通用层已拒绝「新值 + 清除」的歧义组合）。
    await expect(
      assertSshHostCredential('password', values({ password: 'new' }), async () => null, [
        'password',
      ]),
    ).resolves.toBeUndefined();
  });

  it('validates private key format and passphrase (SSH_KEY_INVALID, no key material in error)', async () => {
    const unencrypted = usableEd25519();
    const encrypted = usableEncryptedEd25519('right-passphrase');
    expect(() => assertSshHostPrivateKeyUsable(unencrypted, null)).not.toThrow();
    expect(() => assertSshHostPrivateKeyUsable(encrypted, 'right-passphrase')).not.toThrow();
    for (const [key, passphrase] of [
      ['not a key', null],
      [encrypted, null],
      [encrypted, 'wrong-passphrase'],
    ] as const) {
      let thrown: unknown;
      try {
        assertSshHostPrivateKeyUsable(key, passphrase);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toMatchObject({ code: 'SSH_KEY_INVALID' });
      expect(String((thrown as Error).message)).not.toContain(key.slice(0, 24));
    }

    // 只校验本轮真的动过私钥材料的提交；证书编辑（只改 label）不读取旧 key。
    let reads = 0;
    const readUnencrypted = async (key: string) => {
      reads += 1;
      return key === 'private_key' ? unencrypted : null;
    };
    await validateSshHostPrivateKeySubmission(
      'private_key',
      { label: '改名' },
      readUnencrypted,
      [],
    );
    expect(reads).toBe(0);
    await validateSshHostPrivateKeySubmission(
      'private_key',
      { private_key: unencrypted },
      readUnencrypted,
      [],
    );
    await expect(
      validateSshHostPrivateKeySubmission(
        'private_key',
        { private_key: 'bad' },
        readUnencrypted,
        [],
      ),
    ).rejects.toMatchObject({ code: 'SSH_KEY_INVALID' });
    const readEncrypted = async (key: string) => (key === 'private_key' ? encrypted : null);
    await expect(
      validateSshHostPrivateKeySubmission(
        'private_key',
        { passphrase: 'wrong' },
        readEncrypted,
        [],
      ),
    ).rejects.toMatchObject({ code: 'SSH_KEY_INVALID' });
    await expect(
      validateSshHostPrivateKeySubmission(
        'private_key',
        { passphrase: 'right-passphrase' },
        readEncrypted,
        [],
      ),
    ).resolves.toBeUndefined();
  });

  it('counts an explicit clear as a credential change', () => {
    expect(sshHostSubmittedSecretsOf({}, [])).toEqual({
      privateKey: false,
      passphrase: false,
      password: false,
    });
    expect(sshHostSubmittedSecretsOf({}, ['password'])).toEqual({
      privateKey: false,
      passphrase: false,
      password: true,
    });
    expect(sshHostSubmittedSecretsOf({}, ['passphrase'])).toMatchObject({ passphrase: true });
    expect(sshHostSubmittedSecretsOf({}, ['private_key'])).toMatchObject({ privateKey: true });
  });
});

describe('ssh-host domain: identity-change cleanup', () => {
  const none = { privateKey: false, passphrase: false, password: false };

  it('does nothing for label / tags / notes / default_shell changes', () => {
    expect(
      sshHostCleanupForChange(
        BASE,
        { ...BASE, label: 'x', tags: 't', notes: 'n', defaultShell: '/bin/bash' },
        none,
      ),
    ).toEqual({
      deleteKnownHosts: false,
      clearVerified: false,
      revokeGrants: false,
      dropSessions: false,
    });
  });

  it('deletes known hosts and clears trust for host / port changes', () => {
    expect(sshHostCleanupForChange(BASE, { ...BASE, host: 'other' }, none)).toEqual({
      deleteKnownHosts: true,
      clearVerified: true,
      revokeGrants: true,
      dropSessions: true,
    });
    expect(sshHostCleanupForChange(BASE, { ...BASE, port: 2222 }, none)).toEqual({
      deleteKnownHosts: true,
      clearVerified: true,
      revokeGrants: true,
      dropSessions: true,
    });
  });

  it('keeps known hosts but clears trust for username / auth_method changes', () => {
    expect(sshHostCleanupForChange(BASE, { ...BASE, username: 'other' }, none)).toEqual({
      deleteKnownHosts: false,
      clearVerified: true,
      revokeGrants: true,
      dropSessions: true,
    });
    expect(sshHostCleanupForChange(BASE, { ...BASE, authMethod: 'password' }, none)).toEqual({
      deleteKnownHosts: false,
      clearVerified: true,
      revokeGrants: true,
      dropSessions: true,
    });
  });

  it('only drops sessions for submitted credentials', () => {
    for (const submitted of [
      { privateKey: true, passphrase: false, password: false },
      { privateKey: false, passphrase: true, password: false },
      { privateKey: false, passphrase: false, password: true },
    ]) {
      expect(sshHostCleanupForChange(BASE, BASE, submitted)).toEqual({
        deleteKnownHosts: false,
        clearVerified: false,
        revokeGrants: false,
        dropSessions: true,
      });
    }
  });

  it('drops sessions for an explicit credential clear', () => {
    for (const cleared of [['password'], ['passphrase'], ['private_key']]) {
      expect(sshHostCleanupForChange(BASE, BASE, sshHostSubmittedSecretsOf({}, cleared))).toEqual({
        deleteKnownHosts: false,
        clearVerified: false,
        revokeGrants: false,
        dropSessions: true,
      });
    }
  });
});
