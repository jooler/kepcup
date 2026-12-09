import { describe, expect, it } from 'vitest';
import {
  containsUnsafeText,
  SSH_MAX_JUMP_DEPTH,
  type SshConfigCandidate,
  type SshHostSummary,
} from '@kepcup/shared';
import {
  applySshConfigCandidate,
  initialSshHostValues,
  sshConfigCandidateDisplay,
  sshConfigIdentityHint,
  sshHostAuthLabelKey,
  sshHostCreatePayload,
  sshHostEndpoint,
  sshHostFormFieldTextKeys,
  sshHostListFacts,
  sshHostsForPlugin,
  sshHostUpdatePayload,
  sshHostVerificationLabelKey,
  sshJumpCandidates,
  sshJumpChainText,
  stripEmptySensitiveValues,
  toggleClearSensitiveKey,
  toggleSshJumpHost,
  validateSshHostForm,
  validateSshJumpSelection,
} from './ssh-host-form';

/** 有效表单基线：新增初始值 + 四项身份字段 + 私钥。 */
function validValues(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    label: 'prod-web',
    host: '10.0.0.5',
    port: 22,
    username: 'deploy',
    auth_method: 'private_key',
    private_key: '-----BEGIN OPENSSH PRIVATE KEY-----',
    ...overrides,
  };
}

function host(overrides: Partial<SshHostSummary> = {}): SshHostSummary {
  return {
    id: 'ssh_01',
    instanceId: 'pli_01',
    label: 'prod-web',
    host: '10.0.0.5',
    port: 2222,
    username: 'deploy',
    authMethod: 'private_key',
    defaultShell: '/bin/bash',
    tags: 'prod,web',
    notes: 'notes',
    verifiedAt: null,
    status: 'disconnected',
    keys: [],
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

describe('initialSshHostValues', () => {
  it('新增：默认端口 22 + 私钥认证，不预填任何敏感值', () => {
    expect(initialSshHostValues(null)).toEqual({ port: 22, auth_method: 'private_key' });
  });

  it('编辑：带上现场字段，敏感字段一律不出现在初值里', () => {
    const values = initialSshHostValues(host());
    expect(values).toEqual({
      label: 'prod-web',
      host: '10.0.0.5',
      port: 2222,
      username: 'deploy',
      auth_method: 'private_key',
      default_shell: '/bin/bash',
      tags: 'prod,web',
      notes: 'notes',
    });
    expect(values.private_key).toBeUndefined();
    expect(values.passphrase).toBeUndefined();
    expect(values.password).toBeUndefined();
  });

  it('编辑：defaultShell 为 null 时归一成空串（表单输入值）', () => {
    expect(initialSshHostValues(host({ defaultShell: null })).default_shell).toBe('');
  });
});

describe('validateSshHostForm', () => {
  const none: readonly string[] = [];
  const noClear: readonly string[] = [];

  it('有效表单（新增，带新私钥）通过', () => {
    expect(validateSshHostForm(validValues(), none, noClear)).toBeNull();
  });

  it('label 必填（空白也算空）', () => {
    expect(validateSshHostForm(validValues({ label: '' }), none, noClear)).toBe(
      'ssh.form.error.labelRequired',
    );
    expect(validateSshHostForm(validValues({ label: '   ' }), none, noClear)).toBe(
      'ssh.form.error.labelRequired',
    );
  });

  it('host 必填且不能含空白 / 换行（首尾空白先 trim）', () => {
    expect(validateSshHostForm(validValues({ host: '' }), none, noClear)).toBe(
      'ssh.form.error.hostRequired',
    );
    expect(validateSshHostForm(validValues({ host: '   ' }), none, noClear)).toBe(
      'ssh.form.error.hostRequired',
    );
    expect(validateSshHostForm(validValues({ host: 'my host' }), none, noClear)).toBe(
      'ssh.form.error.hostWhitespace',
    );
    expect(validateSshHostForm(validValues({ host: 'host\nexample' }), none, noClear)).toBe(
      'ssh.form.error.hostWhitespace',
    );
    expect(
      validateSshHostForm(validValues({ host: '  host.example  ' }), none, noClear),
    ).toBeNull();
  });

  it('username 必填且不能包含 @', () => {
    expect(validateSshHostForm(validValues({ username: '' }), none, noClear)).toBe(
      'ssh.form.error.usernameRequired',
    );
    expect(validateSshHostForm(validValues({ username: 'deploy@10.0.0.5' }), none, noClear)).toBe(
      'ssh.form.error.usernameAt',
    );
  });

  it('port 为空 = 默认 22；否则必须是 1–65535 的整数（接受数字字符串）', () => {
    expect(validateSshHostForm(validValues({ port: '' }), none, noClear)).toBeNull();
    expect(validateSshHostForm(validValues({ port: undefined }), none, noClear)).toBeNull();
    expect(validateSshHostForm(validValues({ port: ' 2222 ' }), none, noClear)).toBeNull();
    expect(validateSshHostForm(validValues({ port: 0 }), none, noClear)).toBe(
      'ssh.form.error.portInvalid',
    );
    expect(validateSshHostForm(validValues({ port: 65_536 }), none, noClear)).toBe(
      'ssh.form.error.portInvalid',
    );
    expect(validateSshHostForm(validValues({ port: 1.5 }), none, noClear)).toBe(
      'ssh.form.error.portInvalid',
    );
    expect(validateSshHostForm(validValues({ port: 'abc' }), none, noClear)).toBe(
      'ssh.form.error.portInvalid',
    );
  });

  it('default_shell 为空或以 / 开头', () => {
    expect(validateSshHostForm(validValues({ default_shell: '' }), none, noClear)).toBeNull();
    expect(
      validateSshHostForm(validValues({ default_shell: '/bin/zsh' }), none, noClear),
    ).toBeNull();
    expect(validateSshHostForm(validValues({ default_shell: 'bin/zsh' }), none, noClear)).toBe(
      'ssh.form.error.shellAbsolute',
    );
  });

  it('私钥认证：私钥有值，或已存且未被清除', () => {
    expect(validateSshHostForm(validValues({ private_key: '' }), none, noClear)).toBe(
      'ssh.form.error.privateKeyRequired',
    );
    expect(
      validateSshHostForm(validValues({ private_key: '' }), ['private_key'], noClear),
    ).toBeNull();
    expect(
      validateSshHostForm(validValues({ private_key: '' }), ['private_key'], ['private_key']),
    ).toBe('ssh.form.error.privateKeyRequired');
    expect(
      validateSshHostForm(
        validValues({ private_key: '-----BEGIN PRIVATE KEY-----' }),
        ['private_key'],
        ['private_key'],
      ),
    ).toBe('ssh.form.error.clearConflict');
  });

  it('密码认证：密码有值，或已存且未被清除；不再要求私钥', () => {
    const passwordValues = validValues({
      auth_method: 'password',
      private_key: '',
      password: 's3cret',
    });
    expect(validateSshHostForm(passwordValues, none, noClear)).toBeNull();
    expect(
      validateSshHostForm({ ...passwordValues, password: '' }, ['password'], noClear),
    ).toBeNull();
    expect(validateSshHostForm({ ...passwordValues, password: '' }, none, noClear)).toBe(
      'ssh.form.error.passwordRequired',
    );
    expect(
      validateSshHostForm({ ...passwordValues, password: '' }, ['password'], ['password']),
    ).toBe('ssh.form.error.passwordRequired');
  });

  it('同一 key 既有非空新值又在 clearSecrets → 清除冲突', () => {
    expect(
      validateSshHostForm(validValues({ passphrase: 'new-pass' }), ['passphrase'], ['passphrase']),
    ).toBe('ssh.form.error.clearConflict');
  });
});

describe('toggleClearSensitiveKey', () => {
  it('加入 / 移除去重且幂等', () => {
    expect(toggleClearSensitiveKey([], 'private_key', true)).toEqual(['private_key']);
    expect(toggleClearSensitiveKey(['private_key'], 'private_key', true)).toEqual(['private_key']);
    expect(toggleClearSensitiveKey(['private_key', 'password'], 'private_key', false)).toEqual([
      'password',
    ]);
    expect(toggleClearSensitiveKey(['password'], 'private_key', false)).toEqual(['password']);
  });
});

describe('stripEmptySensitiveValues', () => {
  it('剔除空敏感值，保留显式空串的非敏感字段（= 清空 tags / shell）', () => {
    expect(
      stripEmptySensitiveValues(
        {
          label: 'web',
          private_key: '   ',
          passphrase: '',
          password: 'pw',
          tags: '',
        },
        ['private_key', 'passphrase', 'password'],
      ),
    ).toEqual({ label: 'web', password: 'pw', tags: '' });
  });
});

describe('sshHostsForPlugin', () => {
  it('按 instanceId 过滤，instanceId 为 null 的孤儿行不出现', () => {
    const hosts = [
      host({ id: 'ssh_1', instanceId: 'pli_1' }),
      host({ id: 'ssh_2', instanceId: 'pli_2' }),
      host({ id: 'ssh_3', instanceId: null }),
    ];
    expect(sshHostsForPlugin(hosts, ['pli_1']).map((entry) => entry.id)).toEqual(['ssh_1']);
    expect(sshHostsForPlugin(hosts, ['pli_1', 'pli_2']).map((entry) => entry.id)).toEqual([
      'ssh_1',
      'ssh_2',
    ]);
    expect(sshHostsForPlugin(hosts, [])).toEqual([]);
  });
});

describe('sshHostListFacts（列表投影只含展示事实）', () => {
  it('只返回 label / endpoint / authLabelKey / verifiedLabelKey', () => {
    const facts = sshHostListFacts(
      host({
        keys: [
          {
            keyType: 'ssh-ed25519',
            fingerprintSha256: 'SHA256:secretfingerprint',
            source: 'user_pin',
            createdAt: 1,
            updatedAt: 2,
          },
        ],
      }),
    );
    expect(facts).toEqual({
      label: 'prod-web',
      endpoint: 'deploy@10.0.0.5:2222',
      authLabelKey: 'ssh.auth.privateKey',
      verifiedLabelKey: 'ssh.status.unverified',
    });
    expect(Object.keys(facts).sort()).toEqual([
      'authLabelKey',
      'endpoint',
      'label',
      'verifiedLabelKey',
    ]);
  });

  it('不含 keys / known_hosts / 任何凭据字段（列表不泄漏指纹或公钥）', () => {
    const facts = sshHostListFacts(host());
    const serialized = JSON.stringify(facts);
    for (const forbidden of [
      'SHA256',
      'fingerprint',
      'known_hosts',
      'publicKey',
      'public_key',
      'BEGIN',
    ]) {
      expect(serialized, forbidden).not.toContain(forbidden);
    }
    for (const forbiddenKey of [
      'keys',
      'known_hosts',
      'knownHosts',
      'publicKey',
      'private_key',
      'privateKey',
      'passphrase',
      'password',
      'verifiedAt',
    ]) {
      expect(forbiddenKey in facts, forbiddenKey).toBe(false);
    }
  });
});

describe('sshHostCreatePayload / sshHostUpdatePayload', () => {
  const sensitiveKeys = ['private_key', 'passphrase', 'password'];

  it('create：只含 pluginId / kind / values，永不含 clearSecrets，空敏感值被剔除', () => {
    const payload = sshHostCreatePayload(
      'io.kepcup/ssh-ops',
      {
        label: 'web',
        private_key: '   ',
        password: 'pw',
        tags: '',
      },
      sensitiveKeys,
    );
    expect(payload).toEqual({
      pluginId: 'io.kepcup/ssh-ops',
      kind: 'ssh-host',
      values: { label: 'web', password: 'pw', tags: '' },
    });
    expect('clearSecrets' in payload).toBe(false);
  });

  it('update：clearSecrets 为空时字段不出现', () => {
    const payload = sshHostUpdatePayload(
      'pli_1',
      { label: 'web', private_key: '' },
      sensitiveKeys,
      [],
    );
    expect(payload).toEqual({ id: 'pli_1', values: { label: 'web' } });
    expect('clearSecrets' in payload).toBe(false);
  });

  it('update：显式非空时带上去重后的敏感键（过滤非敏感 / 未声明键）', () => {
    const payload = sshHostUpdatePayload('pli_1', { label: 'web' }, sensitiveKeys, [
      'private_key',
      'private_key',
      'label',
      'unknown',
    ]);
    expect(payload).toEqual({
      id: 'pli_1',
      values: { label: 'web' },
      clearSecrets: ['private_key'],
    });
  });

  it('update：新提交的敏感值保留，空的被剔除（留空 = 保留已存值）', () => {
    const payload = sshHostUpdatePayload(
      'pli_1',
      { private_key: '-----BEGIN KEY-----', passphrase: '', password: 'pw' },
      sensitiveKeys,
      [],
    );
    expect(payload.values).toEqual({ private_key: '-----BEGIN KEY-----', password: 'pw' });
  });
});

describe('展示 helper', () => {
  it('认证方式 / 验证状态映射到 i18n key（未知认证按私钥）', () => {
    expect(sshHostAuthLabelKey('private_key')).toBe('ssh.auth.privateKey');
    expect(sshHostAuthLabelKey('password')).toBe('ssh.auth.password');
    expect(sshHostAuthLabelKey(null)).toBe('ssh.auth.privateKey');
    expect(sshHostVerificationLabelKey(null)).toBe('ssh.status.unverified');
    expect(sshHostVerificationLabelKey(1_700_000_000_000)).toBe('ssh.status.verified');
  });

  it('列表副标题是 username@host:port', () => {
    expect(sshHostEndpoint(host())).toBe('deploy@10.0.0.5:2222');
  });

  it('11 个内置字段都有本地化标题 / 说明 key，未知字段返回 null', () => {
    for (const key of [
      'label',
      'host',
      'port',
      'username',
      'auth_method',
      'private_key',
      'passphrase',
      'password',
      'default_shell',
      'tags',
      'notes',
    ]) {
      expect(sshHostFormFieldTextKeys(key), key).not.toBeNull();
    }
    expect(sshHostFormFieldTextKeys('unknown')).toBeNull();
  });
});

describe('jump chain helpers (D152 Phase 5A)', () => {
  it('candidates exclude the current host and disable unverified hosts', () => {
    const current = host({ id: 'ssh_current' });
    const verified = host({
      id: 'ssh_v',
      label: 'verified',
      username: 'ops',
      port: 22,
      verifiedAt: 10,
    });
    const unverified = host({ id: 'ssh_u', label: 'unverified', verifiedAt: null });
    const candidates = sshJumpCandidates([current, verified, unverified], 'ssh_current', ['ssh_v']);
    expect(candidates).toEqual([
      {
        hostId: 'ssh_v',
        label: 'verified',
        endpoint: 'ops@10.0.0.5:22',
        verified: true,
        selected: true,
        disabled: false,
      },
      expect.objectContaining({
        hostId: 'ssh_u',
        verified: false,
        selected: false,
        disabled: true,
      }),
    ]);
  });

  it('an already selected unverified host stays removable (not disabled)', () => {
    const unverified = host({ id: 'ssh_u', verifiedAt: null });
    const [candidate] = sshJumpCandidates([unverified], 'ssh_current', ['ssh_u']);
    expect(candidate).toMatchObject({ selected: true, verified: false, disabled: false });
  });

  it('toggle keeps first-selection order and de-duplicates', () => {
    expect(toggleSshJumpHost([], 'a', true)).toEqual(['a']);
    expect(toggleSshJumpHost(['a'], 'b', true)).toEqual(['a', 'b']);
    expect(toggleSshJumpHost(['a', 'b'], 'a', true)).toEqual(['b', 'a']);
    expect(toggleSshJumpHost(['a', 'b'], 'a', false)).toEqual(['b']);
    expect(toggleSshJumpHost(['a'], 'a', false)).toEqual([]);
  });

  it('validation covers depth, self, unknown and unverified jumps', () => {
    const hosts = Array.from({ length: SSH_MAX_JUMP_DEPTH + 1 }, (_, index) =>
      host({ id: `ssh_${index}`, verifiedAt: 1 }),
    );
    expect(validateSshJumpSelection([], hosts, 'ssh_current')).toBeNull();
    expect(
      validateSshJumpSelection(
        hosts.map((entry) => entry.id),
        hosts,
        'ssh_current',
      ),
    ).toBe('ssh.form.error.jumpDepth');
    expect(validateSshJumpSelection(['ssh_current'], hosts, 'ssh_current')).toBe(
      'ssh.form.error.jumpSelf',
    );
    expect(validateSshJumpSelection(['ssh_missing'], hosts, 'ssh_current')).toBe(
      'ssh.form.error.jumpUnknown',
    );
    const unverified = host({ id: 'ssh_unverified', verifiedAt: null });
    expect(validateSshJumpSelection([unverified.id], [...hosts, unverified], 'ssh_current')).toBe(
      'ssh.form.error.jumpUnverified',
    );
    expect(validateSshJumpSelection([hosts[0]!.id], hosts, 'ssh_current')).toBeNull();
  });

  it('chain text renders label + user@host:port, falls back to the id, empty chain is empty', () => {
    const a = host({
      id: 'ssh_a',
      label: '堡垒机',
      username: 'ops',
      host: '10.0.0.1',
      port: 22,
      verifiedAt: 1,
    });
    const b = host({
      id: 'ssh_b',
      label: '内网跳板',
      username: 'deploy',
      host: '10.0.0.2',
      port: 2222,
      verifiedAt: 1,
    });
    expect(sshJumpChainText(['ssh_a', 'ssh_missing', 'ssh_b'], [a, b])).toBe(
      '堡垒机 (ops@10.0.0.1:22) → ssh_missing → 内网跳板 (deploy@10.0.0.2:2222)',
    );
    expect(sshJumpChainText([], [a, b])).toBe('');
  });
});

describe('ssh_config 导入预填（D152 Phase 5C）', () => {
  const candidate: SshConfigCandidate = {
    alias: 'prod',
    label: 'prod',
    host: 'prod.example.com',
    port: 2222,
    username: 'deploy',
    identityFileHint: '~/.ssh/id_prod',
  };

  it('只写 label / host / port / username，认证方式固定私钥，保留用户已输入的私钥', () => {
    const next = applySshConfigCandidate(
      { private_key: '-----BEGIN OPENSSH PRIVATE KEY-----', tags: 'prod' },
      candidate,
    );
    expect(next).toEqual({
      private_key: '-----BEGIN OPENSSH PRIVATE KEY-----',
      tags: 'prod',
      label: 'prod',
      host: 'prod.example.com',
      port: 2222,
      username: 'deploy',
      auth_method: 'private_key',
    });
  });

  it('IdentityFile 只作为提示，不写进表单值（更不读取文件内容）', () => {
    const next = applySshConfigCandidate({}, candidate);
    expect(Object.values(next)).not.toContain('~/.ssh/id_prod');
    expect(JSON.stringify(next)).not.toContain('id_prod');
    expect(sshConfigIdentityHint(candidate)).toBe('~/.ssh/id_prod');
    expect(sshConfigIdentityHint({ ...candidate, identityFileHint: undefined })).toBeNull();
  });

  it('切到私钥认证时清掉 password，保留 private_key / passphrase', () => {
    const next = applySshConfigCandidate(
      {
        password: 'old-password',
        passphrase: 'key-passphrase',
        private_key: '-----BEGIN OPENSSH PRIVATE KEY-----',
      },
      candidate,
    );
    expect(next).not.toHaveProperty('password');
    expect(next.passphrase).toBe('key-passphrase');
    expect(next.private_key).toBe('-----BEGIN OPENSSH PRIVATE KEY-----');
    expect(next.auth_method).toBe('private_key');
  });

  it('展示投影清洗 alias / host / username / hint 的 bidi 与 C1 控制字符', () => {
    const display = sshConfigCandidateDisplay({
      ...candidate,
      label: 'prod\u202e',
      host: 'exa\u202emple.com',
      username: 'dep\u0085loy',
      identityFileHint: '~/.ssh/\u202eid_prod',
    });
    expect(containsUnsafeText(display.label)).toBe(false);
    expect(containsUnsafeText(display.endpoint)).toBe(false);
    expect(display.identityFileHint).not.toBeNull();
    expect(containsUnsafeText(display.identityFileHint ?? '')).toBe(false);
    expect(display.endpoint.endsWith(':2222')).toBe(true);
  });
});
