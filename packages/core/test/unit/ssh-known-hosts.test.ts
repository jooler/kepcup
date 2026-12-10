import { createHash, generateKeyPairSync } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import ssh2 from 'ssh2';
import { createTestStack, type TestStack } from '@kepcup/testkit';
import type { SshHostRow } from '../../src/domain/ssh-hosts.js';
import {
  normalizeSshHostInput,
  SshHostsStore,
  type SshHostsService,
} from '../../src/domain/ssh-hosts.js';
import {
  describePresentedHostKey,
  hostPortKey,
  SshKnownHostsService,
  sha256Fingerprint,
} from '../../src/ssh/known-hosts.js';
import type { SshPresentedHostKey } from '../../src/ssh/types.js';
import { rawMain } from '../support/raw-db.js';

/**
 * D152 Phase 2A known hosts（65 号文档 §4.4 / §6.3）：`host_port_key` 规范化、
 * SHA256 指纹、verify 三态（unverified / ok / mismatch）、trust 的**重新探测**
 * 校验、user_replaced 删除同地址旧行、多 key type 并存、list 不含 publicKey。
 *
 * 用真实 sqlite（TestStack 的 main DB）落 `ssh_known_hosts`，但 `hosts` 与
 * `probePresentedKey` 是注入的假实现：本文件不联网，broker 的行为在
 * `test/integration/ssh-broker.test.ts` 用本地 SSH server 覆盖。
 */

const NOW = 1_700_000_000_000;

/**
 * 测试用 `ssh-ed25519` 公钥 blob（SSH wire format）。
 *
 * 不用 `ssh2.utils.generateKeyPairSync('ed25519')`：ssh2 1.17.0 生成 OpenSSH
 * 私钥时会把公钥开头的 0x00 字节剥掉，公钥以 0x00 开头（约 1/256）时产出的
 * 私钥会被 `parseKey` 判为 “Malformed OpenSSH private key”，测试随之偶发
 * 失败（macOS CI）。这里用 node:crypto 生成密钥，并按固定 32 字节长度拼出
 * wire format：`string "ssh-ed25519"` + `string <32-byte key>`。
 */
function testEd25519Blob(): Buffer {
  const { publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const name = Buffer.from('ssh-ed25519', 'ascii');
  const nameLen = Buffer.alloc(4);
  nameLen.writeUInt32BE(name.length);
  const keyLen = Buffer.alloc(4);
  keyLen.writeUInt32BE(raw.length);
  return Buffer.concat([nameLen, name, keyLen, raw]);
}

function keyBlobOf(privateKey: string): Buffer {
  const parsed = ssh2.utils.parseKey(privateKey);
  if (parsed instanceof Error || Array.isArray(parsed)) throw new Error('test key unparsable');
  return Buffer.from(parsed.getPublicSSH());
}

describe('hostPortKey', () => {
  it('lowercases DNS names and keeps IPv4 host:port form', () => {
    expect(hostPortKey('Deploy.Example.COM', 22)).toBe('deploy.example.com:22');
    expect(hostPortKey(' 192.168.1.5 ', 2222)).toBe('192.168.1.5:2222');
  });

  it('brackets IPv6 literals and preserves explicit brackets', () => {
    expect(hostPortKey('::1', 22)).toBe('[::1]:22');
    expect(hostPortKey('Fe80::AB', 2200)).toBe('[fe80::ab]:2200');
    expect(hostPortKey('[fe80::1]', 22)).toBe('[fe80::1]:22');
  });
});

describe('host address normalization', () => {
  const values = (host: unknown) => ({
    label: '测试主机',
    host,
    username: 'deploy',
    auth_method: 'password',
    password: 'pw',
  });

  it('stores IPv6 without a matched bracket pair and keeps bare IPv6 as-is', () => {
    expect(normalizeSshHostInput(values('[::1]'), null).host).toBe('::1');
    expect(normalizeSshHostInput(values('[fe80::1]'), null).host).toBe('fe80::1');
    expect(normalizeSshHostInput(values('::1'), null).host).toBe('::1');
    expect(normalizeSshHostInput(values('deploy.example.com'), null).host).toBe(
      'deploy.example.com',
    );
  });

  it('refuses a lone bracket', () => {
    expect(() => normalizeSshHostInput(values('[::1'), null)).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
    expect(() => normalizeSshHostInput(values('::1]'), null)).toThrowError(
      expect.objectContaining({ code: 'INVALID_INPUT' }),
    );
  });
});

describe('host key fingerprint', () => {
  it('computes the OpenSSH SHA256 fingerprint from the public key blob', () => {
    const blob = testEd25519Blob();
    const presented = describePresentedHostKey(blob);
    const expected = `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
    expect(presented.fingerprintSha256).toBe(expected);
    expect(presented.keyType).toBe('ssh-ed25519');
    expect(presented.publicKey).toBe(blob.toString('base64'));
    expect(sha256Fingerprint(blob)).toBe(expected);
  });

  it('rejects unparsable key material with SSH_KEY_INVALID', () => {
    expect(() => describePresentedHostKey(Buffer.from('not a key'))).toThrowError(
      expect.objectContaining({ code: 'SSH_KEY_INVALID' }),
    );
  });
});

describe('SshKnownHostsService', () => {
  let stack: TestStack;
  let counter = 0;
  const audits: Array<{ action: string; detail: Record<string, unknown> }> = [];
  const drops: string[] = [];

  beforeAll(async () => {
    stack = await createTestStack({ sshOps: true });
  });

  afterAll(async () => {
    await stack.cleanup();
  });

  function seedHost(
    overrides: Partial<Record<'host' | 'port' | 'username' | 'authMethod', string | number>> = {},
  ): SshHostRow {
    const id = `ssh_test${(counter += 1)}`;
    const host = {
      id,
      instanceId: null,
      label: '测试主机',
      host: (overrides.host as string | undefined) ?? 'deploy.example.com',
      port: (overrides.port as number | undefined) ?? 22,
      username: (overrides.username as string | undefined) ?? 'deploy',
      authMethod: (overrides.authMethod as 'private_key' | 'password' | undefined) ?? 'password',
      defaultShell: null,
      tags: '',
      notes: '',
      verifiedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
      deletedAt: null,
    } satisfies SshHostRow;
    rawMain(stack.core.services)
      .prepare(
        `insert into ssh_hosts
           (id, instance_id, label, host, port, username, auth_method, default_shell, tags, notes,
            verified_at, created_at, updated_at, deleted_at)
         values (?, null, ?, ?, ?, ?, ?, null, '', '', null, ?, ?, null)`,
      )
      .run(host.id, host.label, host.host, host.port, host.username, host.authMethod, NOW, NOW);
    return host;
  }

  function serviceFor(
    host: SshHostRow,
    probePresentedKey: () => Promise<SshPresentedHostKey>,
  ): SshKnownHostsService {
    return new SshKnownHostsService({
      db: stack.core.services.mainDb!,
      clock: { now: () => NOW },
      hosts: {
        get: async (id: string) => (id === host.id ? host : null),
        // D152 5A 复审 P2: trust() bumps the connection generation before dropping
        // sessions; this fake only needs the seam to exist.
        bumpRevision: () => {},
      } as unknown as SshHostsService,
      probePresentedKey,
      dropSessions: async (hostId) => {
        drops.push(hostId);
      },
      audit: {
        recordSystem: (action, detail) => {
          audits.push({ action, detail });
        },
      },
    });
  }

  function pinnedRows(hostId: string): Array<Record<string, unknown>> {
    return rawMain(stack.core.services)
      .prepare('select * from ssh_known_hosts where host_id = ? order by key_type')
      .all(hostId) as Array<Record<string, unknown>>;
  }

  function verifiedAtOf(hostId: string): number | null {
    const row = rawMain(stack.core.services)
      .prepare('select verified_at from ssh_hosts where id = ?')
      .get(hostId) as { verified_at: number | null } | undefined;
    return row?.verified_at ?? null;
  }

  it('verify: no pinned key → unverified with the presented key and no expectations', async () => {
    const host = seedHost();
    const presented = describePresentedHostKey(testEd25519Blob());
    const service = serviceFor(host, async () => presented);
    const result = await service.verify(host.id, testEd25519Blob());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unverified');
    expect(result.expected).toEqual([]);
    expect(result.presented.keyType).toBe('ssh-ed25519');
  });

  it('verify: matching pin → ok; different key of the same type → mismatch', async () => {
    const host = seedHost();
    const blob = testEd25519Blob();
    const presented = describePresentedHostKey(blob);
    const service = serviceFor(host, async () => presented);
    await service.trust(
      host.id,
      { keyType: presented.keyType, fingerprintSha256: presented.fingerprintSha256 },
      'user_pin',
    );

    const matched = await service.verify(host.id, blob);
    expect(matched).toEqual({
      ok: true,
      keyType: presented.keyType,
      fingerprintSha256: presented.fingerprintSha256,
    });

    const other = describePresentedHostKey(testEd25519Blob());
    const mismatch = await service.verify(host.id, testEd25519Blob());
    expect(mismatch.ok).toBe(false);
    if (mismatch.ok) return;
    expect(mismatch.reason).toBe('mismatch');
    expect(mismatch.expected).toEqual([
      { keyType: presented.keyType, fingerprintSha256: presented.fingerprintSha256 },
    ]);
    expect(mismatch.presented).not.toEqual({
      keyType: presented.keyType,
      fingerprintSha256: presented.fingerprintSha256,
    });
    expect(other.keyType).toBe('ssh-ed25519');
  });

  it('trust: re-probes and refuses a fingerprint the host does not present', async () => {
    const host = seedHost();
    const real = describePresentedHostKey(testEd25519Blob());
    const userSaw = describePresentedHostKey(testEd25519Blob());
    let probes = 0;
    const service = serviceFor(host, async () => {
      probes += 1;
      return real;
    });
    await expect(
      service.trust(
        host.id,
        { keyType: userSaw.keyType, fingerprintSha256: userSaw.fingerprintSha256 },
        'user_pin',
      ),
    ).rejects.toMatchObject({ code: 'SSH_HOST_KEY_MISMATCH' });
    expect(probes).toBe(1); // trust always re-probes; it never trusts client input
    expect(pinnedRows(host.id)).toHaveLength(0);
    expect(verifiedAtOf(host.id)).toBeNull();
    expect(audits.some((entry) => entry.action === 'ssh_host_key_mismatch')).toBe(true);
  });

  it('trust user_pin writes the row, sets verified_at and lists without publicKey', async () => {
    const host = seedHost();
    const blob = testEd25519Blob();
    const presented = describePresentedHostKey(blob);
    const service = serviceFor(host, async () => presented);
    await service.trust(
      host.id,
      { keyType: presented.keyType, fingerprintSha256: presented.fingerprintSha256 },
      'user_pin',
    );

    expect(verifiedAtOf(host.id)).toBe(NOW);
    const rows = pinnedRows(host.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      host_port_key: 'deploy.example.com:22',
      key_type: 'ssh-ed25519',
      fingerprint_sha256: presented.fingerprintSha256,
      public_key: blob.toString('base64'),
      source: 'user_pin',
    });
    const keys = await service.list(host.id);
    expect(keys).toHaveLength(1);
    expect(Object.keys(keys[0] ?? {})).not.toContain('publicKey');
    expect(keys[0]?.source).toBe('user_pin');
    expect(audits.some((entry) => entry.action === 'ssh_host_trusted')).toBe(true);
    // Trusting changes the trust root: existing sessions of that host must be dropped.
    expect(drops).toContain(host.id);
  });

  it('trust user_pin refuses to overwrite a different key of the same type', async () => {
    const host = seedHost();
    const first = describePresentedHostKey(testEd25519Blob());
    let probe = first;
    const service = serviceFor(host, async () => probe);
    await service.trust(
      host.id,
      { keyType: first.keyType, fingerprintSha256: first.fingerprintSha256 },
      'user_pin',
    );

    // Same algorithm, different key (server re-keyed): user_pin must not silently
    // replace it — that is the explicit replaceKey flow.
    probe = describePresentedHostKey(testEd25519Blob());
    await expect(
      service.trust(
        host.id,
        { keyType: probe.keyType, fingerprintSha256: probe.fingerprintSha256 },
        'user_pin',
      ),
    ).rejects.toMatchObject({ code: 'SSH_HOST_KEY_MISMATCH' });
    const rows = pinnedRows(host.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.fingerprint_sha256).toBe(first.fingerprintSha256);
    expect(audits.some((entry) => entry.action === 'ssh_host_key_mismatch')).toBe(true);

    // user_replaced is the explicit path and still succeeds.
    await service.trust(
      host.id,
      { keyType: probe.keyType, fingerprintSha256: probe.fingerprintSha256 },
      'user_replaced',
    );
    expect(pinnedRows(host.id)).toHaveLength(1);
    expect(pinnedRows(host.id)[0]?.source).toBe('user_replaced');
  });

  it('trust user_replaced deletes every old key type of the same host:port', async () => {
    const host = seedHost();
    const oldBlob = testEd25519Blob();
    const oldPresented = describePresentedHostKey(oldBlob);
    const store = new SshHostsStore(stack.core.services.mainDb!);
    await store.upsertKey({
      hostId: host.id,
      hostPortKey: hostPortKey(host.host, host.port),
      keyType: oldPresented.keyType,
      fingerprintSha256: oldPresented.fingerprintSha256,
      publicKey: oldPresented.publicKey,
      source: 'user_pin',
      now: NOW,
    });
    // A second algorithm pinned at the same address must also disappear on replace.
    await store.upsertKey({
      hostId: host.id,
      hostPortKey: hostPortKey(host.host, host.port),
      keyType: 'ssh-rsa',
      fingerprintSha256: 'SHA256:second-algorithm',
      publicKey: 'second',
      source: 'user_pin',
      now: NOW,
    });

    const newBlob = testEd25519Blob();
    const newPresented = describePresentedHostKey(newBlob);
    const service = serviceFor(host, async () => newPresented);
    await service.trust(
      host.id,
      { keyType: newPresented.keyType, fingerprintSha256: newPresented.fingerprintSha256 },
      'user_replaced',
    );

    const rows = pinnedRows(host.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      key_type: newPresented.keyType,
      source: 'user_replaced',
    });
    expect(audits.some((entry) => entry.action === 'ssh_host_key_replaced')).toBe(true);
  });

  it('keeps multiple key types at the same host:port (user_pin upserts only its own row)', async () => {
    const host = seedHost();
    const firstBlob = testEd25519Blob();
    const first = describePresentedHostKey(firstBlob);
    const service = serviceFor(host, async () => first);
    await service.trust(
      host.id,
      { keyType: first.keyType, fingerprintSha256: first.fingerprintSha256 },
      'user_pin',
    );

    // A second algorithm at the same host:port must coexist with the first pin.
    const rsaPair = ssh2.utils.generateKeyPairSync('rsa', { bits: 2048 });
    const secondBlob = keyBlobOf(rsaPair.private);
    const second = describePresentedHostKey(secondBlob);
    expect(second.keyType).toBe('ssh-rsa');
    const store = new SshHostsStore(stack.core.services.mainDb!);
    await store.upsertKey({
      hostId: host.id,
      hostPortKey: hostPortKey(host.host, host.port),
      keyType: second.keyType,
      fingerprintSha256: second.fingerprintSha256,
      publicKey: second.publicKey,
      source: 'user_pin',
      now: NOW,
    });

    expect(await service.verify(host.id, firstBlob)).toMatchObject({ ok: true });
    expect(await service.verify(host.id, secondBlob)).toMatchObject({ ok: true });
    expect(await service.list(host.id)).toHaveLength(2);
  });

  it('deleteForHost drops every pin', async () => {
    const host = seedHost();
    const presented = describePresentedHostKey(testEd25519Blob());
    const service = serviceFor(host, async () => presented);
    await service.trust(
      host.id,
      { keyType: presented.keyType, fingerprintSha256: presented.fingerprintSha256 },
      'user_pin',
    );
    await service.deleteForHost(host.id);
    expect(pinnedRows(host.id)).toHaveLength(0);
  });

  it('unknown / soft-deleted host → SSH_HOST_UNKNOWN', async () => {
    const presented = describePresentedHostKey(testEd25519Blob());
    const missing = seedHost();
    const service = serviceFor({ ...missing, id: 'ssh_other' }, async () => presented);
    await expect(service.verify(missing.id, testEd25519Blob())).rejects.toMatchObject({
      code: 'SSH_HOST_UNKNOWN',
    });
  });
});
