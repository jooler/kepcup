import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import ssh2 from 'ssh2';
import type { PluginInstanceSummary } from '@kepcup/shared';
import { buildPluginFixture, createTestStack, type TestStack } from '@kepcup/testkit';

import { pluginInstanceSecretName } from '../../src/plugins/instances.js';
import { rawMain } from '../support/raw-db.js';

/**
 * D152 Phase 1A：`ssh-host` 实例 = 主机库存行（65 号文档 §5.4 / §5.5）。
 *
 * 覆盖：创建（密钥只进 secrets、非密字段只进 ssh_hosts、config_json 恒 `{}`）、条件
 * 必填 / 认证方式切换、主机身份变更的清理（known_hosts / verified_at / grants / 会话）、
 * 实例删除与插件卸载的清理链路、`instanceCounts.ssh` 的 live 口径、未启用 sshOps 的
 * fail-closed 行为。Phase 1 不联网、不装 ssh2。
 */

const PLUGIN_ID = 'io.test/ssh-ops';

function generateUsableEd25519(): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const key = ssh2.utils.generateKeyPairSync('ed25519').private;
    const parsed = ssh2.utils.parseKey(key);
    if (!(parsed instanceof Error) && !Array.isArray(parsed)) return key;
  }
  throw new Error('ssh2 连续生成了无法解析的 ed25519 私钥');
}

const PRIVATE_KEY = generateUsableEd25519();
const ROTATED_PRIVATE_KEY = generateUsableEd25519();

/**
 * ssh2 1.17.0 的 generateKeyPairSync 会剥掉 ed25519 公钥开头的 0x00，约 1/256
 * 的密钥因此变成 ssh-keygen / parseKey 都拒绝的「Malformed OpenSSH private key」。
 * 测试要的是一把可用的加密私钥，所以丢掉这种生成结果再生成。
 */
function generateUsableEncryptedEd25519(passphrase: string): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const encrypted = ssh2.utils.generateKeyPairSync('ed25519', {
      passphrase,
      cipher: 'aes256-gcm@openssh.com',
      rounds: 16,
    }).private;
    const parsed = ssh2.utils.parseKey(encrypted, passphrase);
    if (!(parsed instanceof Error) && !Array.isArray(parsed)) return encrypted;
  }
  throw new Error('ssh2 连续生成了无法解析的加密 ed25519 私钥');
}

const HOST_VALUES = {
  label: '生产服务器',
  host: 'deploy.example.com',
  username: 'deploy',
  auth_method: 'private_key',
  private_key: PRIVATE_KEY,
};

const root = mkdtempSync(path.join(tmpdir(), 'ssh-host-instances-'));
const stacks: TestStack[] = [];

afterAll(async () => {
  for (const stack of stacks) await stack.cleanup();
  rmSync(root, { recursive: true, force: true });
});

async function setup(options: { sshOps?: boolean } = {}): Promise<TestStack> {
  const stack = await createTestStack({ sshOps: options.sshOps ?? true });
  stacks.push(stack);
  return stack;
}

let fixtureCounter = 0;

async function sshFixture(): Promise<{ path: string; sha256: string }> {
  const built = await buildPluginFixture({
    dir: path.join(root, `fx-${(fixtureCounter += 1)}`),
    manifest: {
      id: PLUGIN_ID,
      instances: ['ssh-host'],
      contributions: null,
    },
  });
  return { path: built.path, sha256: built.sha256 };
}

async function install(core: TestStack['core'], fixture: { path: string; sha256: string }) {
  return (await core.rpc.call('plugins.install', {
    source: { kind: 'file', path: fixture.path },
    sha256: fixture.sha256,
    userConfig: {},
  })) as { plugin: { id: string } };
}

async function createHost(
  core: TestStack['core'],
  values: Record<string, unknown> = HOST_VALUES,
): Promise<PluginInstanceSummary> {
  const result = (await core.rpc.call('plugins.instances.create', {
    pluginId: PLUGIN_ID,
    kind: 'ssh-host',
    values,
  })) as { instance: PluginInstanceSummary };
  return result.instance;
}

function db(core: TestStack['core']) {
  return rawMain(core.services);
}

function hostRows(core: TestStack['core']): Array<Record<string, unknown>> {
  return db(core).prepare('select * from ssh_hosts order by created_at asc, id asc').all() as Array<
    Record<string, unknown>
  >;
}

function liveHostRows(core: TestStack['core']): Array<Record<string, unknown>> {
  return db(core).prepare('select * from ssh_hosts where deleted_at is null').all() as Array<
    Record<string, unknown>
  >;
}

function liveGrantRows(core: TestStack['core'], hostId: string): Array<Record<string, unknown>> {
  return db(core)
    .prepare('select * from ssh_host_grants where host_id = ? and revoked_at is null')
    .all(hostId) as Array<Record<string, unknown>>;
}

/** Seeds trusted-state side rows that only later phases write through services. */
function seedHostState(
  core: TestStack['core'],
  hostId: string,
  options: { grantId?: string } = {},
): void {
  const conn = db(core);
  conn.prepare('update ssh_hosts set verified_at = ? where id = ?').run(1_700_000_000_000, hostId);
  // Idempotent seeding (test 3 re-seeds after cleanups).
  conn.prepare('delete from ssh_known_hosts where host_id = ?').run(hostId);
  conn.prepare('delete from ssh_host_bots where host_id = ?').run(hostId);
  conn
    .prepare(
      `insert into ssh_known_hosts
         (host_id, host_port_key, key_type, fingerprint_sha256, public_key, source, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      hostId,
      'deploy.example.com:22',
      'ssh-ed25519',
      'SHA256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'AAAAB3NzaC1lZDI1NTE5AAAAI',
      'user_pin',
      1_700_000_000_000,
      1_700_000_000_000,
    );
  conn
    .prepare('insert into ssh_host_bots (host_id, bot_id, created_at) values (?, ?, ?)')
    .run(hostId, 'bot_test', 1_700_000_000_000);
  conn
    .prepare(
      `insert into ssh_host_grants
         (id, bot_id, host_id, conversation_id, verb, action_hash, action_preview,
          approval_id, created_at, expires_at, last_used_at, revoked_at)
       values (?, ?, ?, null, 'exec', ?, ?, null, ?, ?, null, null)`,
    )
    .run(
      options.grantId ?? `sshg_${hostId}`,
      'bot_test',
      hostId,
      'hash-of-command',
      'echo hello',
      1_700_000_000_000,
      1_800_000_000_000,
    );
}

describe('ssh-host instances (D152 Phase 1A)', () => {
  it('创建：密钥只进 secrets，非密字段只进 ssh_hosts，config_json 恒 {}', async () => {
    const { core } = await setup();
    const fixture = await sshFixture();
    await install(core, fixture);

    const inspect = (await core.rpc.call('plugins.inspect', {
      source: { kind: 'file', path: fixture.path },
    })) as {
      installable: boolean;
      configFields: Array<Record<string, unknown>>;
    };
    expect(inspect.installable).toBe(true);
    expect(inspect.configFields).toEqual([]);

    const instance = await createHost(core);
    expect(instance.title).toBe('生产服务器');
    expect(instance.kind).toBe('ssh-host');
    // 双源禁止：config_json 不复制连接字段。
    expect(instance.values).toEqual({});

    const rows = hostRows(core);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: expect.stringMatching(/^ssh_/),
      instance_id: instance.id,
      label: '生产服务器',
      host: 'deploy.example.com',
      port: 22,
      username: 'deploy',
      auth_method: 'private_key',
      default_shell: null,
      tags: '',
      notes: '',
      verified_at: null,
      deleted_at: null,
    });

    // 实例行的 config_json 是 `{}`；密钥走 instance secret。
    const instanceRow = db(core)
      .prepare('select * from plugin_instances where id = ?')
      .get(instance.id) as Record<string, unknown>;
    expect(instanceRow.config_json).toBe('{}');
    const listed = (await core.rpc.call('plugins.instances.list', {
      pluginId: PLUGIN_ID,
    })) as { instances: PluginInstanceSummary[] };
    expect(listed.instances[0]!.storedSensitiveKeys).toEqual(['private_key']);
    expect(
      await core.services.domain!.secrets.getValue(
        pluginInstanceSecretName(PLUGIN_ID, instance.id, 'private_key'),
      ),
    ).toBe(PRIVATE_KEY);

    const hosts = (await core.rpc.call('ssh.hosts.list', undefined)) as {
      hosts: Array<Record<string, unknown>>;
    };
    expect(hosts.hosts).toHaveLength(1);
    expect(hosts.hosts[0]).toMatchObject({
      instanceId: instance.id,
      label: '生产服务器',
      host: 'deploy.example.com',
      port: 22,
      username: 'deploy',
      authMethod: 'private_key',
      verifiedAt: null,
      status: 'disconnected',
      keys: [],
    });

    // 插件摘要的实例表单：ssh-host 内置 11 个字段；私钥敏感 + 多行 + 32k 上限。
    const list = (await core.rpc.call('plugins.list', undefined)) as {
      plugins: Array<{
        id: string;
        instanceFields: Array<Record<string, unknown>>;
      }>;
    };
    const summary = list.plugins.find((plugin) => plugin.id === PLUGIN_ID)!;
    expect(summary.instanceFields).toHaveLength(11);
    expect(summary.instanceFields.map((field) => field.key)).toEqual([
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
    ]);
    expect(summary.instanceFields.find((field) => field.key === 'private_key')).toMatchObject({
      type: 'string',
      required: false,
      sensitive: true,
      multiline: true,
      maxLength: 32_768,
    });
    expect(summary.instanceFields.find((field) => field.key === 'auth_method')).toMatchObject({
      required: true,
      options: ['private_key', 'password'],
    });

    // known_hosts 只以 key type + 指纹投影，public_key 不出 core。
    db(core)
      .prepare(
        `insert into ssh_known_hosts
           (host_id, host_port_key, key_type, fingerprint_sha256, public_key, source, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rows[0]!.id as string,
        'deploy.example.com:22',
        'ssh-ed25519',
        'SHA256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        'AAAAB3NzaC1lZDI1NTE5AAAAI-secret-blob',
        'user_pin',
        1_700_000_000_000,
        1_700_000_000_000,
      );
    const withKeys = (await core.rpc.call('ssh.hosts.list', undefined)) as {
      hosts: Array<{ keys: Array<Record<string, unknown>> }>;
    };
    expect(withKeys.hosts[0]!.keys).toEqual([
      {
        keyType: 'ssh-ed25519',
        fingerprintSha256: 'SHA256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        source: 'user_pin',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
    ]);
    expect(withKeys.hosts[0]!.keys[0]).not.toHaveProperty('publicKey');
  });

  it('条件必填：私钥 / 密码按认证方式要求，切换回私钥时旧密码 secret 保留', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());

    await expect(
      createHost(core, { label: '无密钥', host: 'a.example.com', username: 'u' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', message: expect.stringContaining('私钥') });
    // 补偿：失败的创建不留实例行 / 主机行。
    expect(hostRows(core)).toHaveLength(0);
    expect(
      (await core.rpc.call('plugins.instances.list', { pluginId: PLUGIN_ID })) as {
        instances: unknown[];
      },
    ).toMatchObject({ instances: [] });

    await expect(
      createHost(core, {
        label: '无密码',
        host: 'b.example.com',
        username: 'u',
        auth_method: 'password',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', message: expect.stringContaining('密码') });

    // 未知认证方式由通用 options 校验拒绝。
    await expect(
      createHost(core, {
        label: 'agent',
        host: 'c.example.com',
        username: 'u',
        auth_method: 'agent',
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('认证方式'),
    });

    const instance = await createHost(core, {
      label: '密码主机',
      host: 'password.example.com',
      username: 'ops',
      auth_method: 'password',
      password: 's3cret',
    });
    expect(hostRows(core)[0]!.auth_method).toBe('password');

    // 切回 private_key 但既没有提交私钥也没有存量私钥 → 拒绝。
    await expect(
      core.rpc.call('plugins.instances.update', {
        id: instance.id,
        values: { auth_method: 'private_key' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', message: expect.stringContaining('私钥') });

    // auth 切换不自动删除旧 secret；需要删除时走显式 `clearSecrets`（见下一个用例）。
    const listed = (await core.rpc.call('plugins.instances.list', {
      pluginId: PLUGIN_ID,
    })) as { instances: PluginInstanceSummary[] };
    expect(listed.instances[0]!.storedSensitiveKeys).toEqual(['password']);
    expect(
      await core.services.domain!.secrets.getValue(
        pluginInstanceSecretName(PLUGIN_ID, instance.id, 'password'),
      ),
    ).toBe('s3cret');
  });

  it('字段校验：host 空白 / username @ / port 越界 / default_shell 相对路径均被拒', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const invalid: Array<Record<string, unknown>> = [
      { label: '空白地址', host: 'deploy example.com', username: 'u' },
      { label: '换行地址', host: 'deploy\nexample.com', username: 'u' },
      { label: '用户带 @', host: 'h.example.com', username: 'u@x' },
      { label: '端口 0', host: 'h.example.com', username: 'u', port: 0 },
      { label: '端口过大', host: 'h.example.com', username: 'u', port: 65_536 },
      { label: '相对 shell', host: 'h.example.com', username: 'u', default_shell: 'bash' },
    ];
    for (const values of invalid) {
      await expect(createHost(core, { ...values, private_key: PRIVATE_KEY })).rejects.toMatchObject(
        { code: 'INVALID_INPUT' },
      );
    }
    expect(hostRows(core)).toHaveLength(0);
  });

  it('显式 clearSecrets：auth 所需凭据不可清除，切换后可清旧密码，passphrase 可清', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const instance = await createHost(core, {
      label: '密码主机',
      host: 'pw.example.com',
      username: 'ops',
      auth_method: 'password',
      password: 's3cret',
    });
    const hostId = hostRows(core)[0]!.id as string;
    const secrets = core.services.domain!.secrets;
    const secretName = (key: string) => pluginInstanceSecretName(PLUGIN_ID, instance.id, key);
    seedHostState(core, hostId);

    // password 认证下清除 password：条件必填复检把它视为无存值 → 拒绝（不留无法认证的主机）。
    await expect(
      core.rpc.call('plugins.instances.update', {
        id: instance.id,
        values: {},
        clearSecrets: ['password'],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', message: expect.stringContaining('密码') });
    expect(await secrets.getValue(secretName('password'))).toBe('s3cret');

    // 同一 key 既提交新值又要求清除：语义歧义 → 拒绝。
    await expect(
      core.rpc.call('plugins.instances.update', {
        id: instance.id,
        values: { private_key: PRIVATE_KEY },
        clearSecrets: ['private_key'],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', message: expect.stringContaining('同时') });
    expect(await secrets.getValue(secretName('private_key'))).toBeNull();

    // 切 private_key + 新私钥 + 显式清 password：成功；清 verified_at、撤 grant、删旧密码。
    const updated = (await core.rpc.call('plugins.instances.update', {
      id: instance.id,
      values: { auth_method: 'private_key', private_key: PRIVATE_KEY },
      clearSecrets: ['password'],
    })) as { instance: PluginInstanceSummary };
    expect(updated.instance.storedSensitiveKeys).toEqual(['private_key']);
    expect(await secrets.getValue(secretName('password'))).toBeNull();
    expect(await secrets.getValue(secretName('private_key'))).toBe(PRIVATE_KEY);
    expect(hostRows(core)[0]).toMatchObject({ auth_method: 'private_key', verified_at: null });
    expect(liveGrantRows(core, hostId)).toHaveLength(0);

    // passphrase：可设置，也可显式清除。
    await core.rpc.call('plugins.instances.update', {
      id: instance.id,
      values: { passphrase: 'pp' },
    });
    expect(await secrets.getValue(secretName('passphrase'))).toBe('pp');
    await core.rpc.call('plugins.instances.update', {
      id: instance.id,
      values: {},
      clearSecrets: ['passphrase'],
    });
    expect(await secrets.getValue(secretName('passphrase'))).toBeNull();
    const listed = (await core.rpc.call('plugins.instances.list', {
      pluginId: PLUGIN_ID,
    })) as { instances: PluginInstanceSummary[] };
    expect(listed.instances[0]!.storedSensitiveKeys).toEqual(['private_key']);

    // 只允许清除已声明且 sensitive 的字段。
    await expect(
      core.rpc.call('plugins.instances.update', {
        id: instance.id,
        values: {},
        clearSecrets: ['host'],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      core.rpc.call('plugins.instances.update', {
        id: instance.id,
        values: {},
        clearSecrets: ['nope'],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // 清除 / 编辑之后 config_json 仍恒 `{}`。
    const instanceRow = db(core)
      .prepare('select config_json from plugin_instances where id = ?')
      .get(instance.id) as { config_json: string };
    expect(instanceRow.config_json).toBe('{}');
  });

  it('更新清理：label 不动信任，host/port 清 known_hosts，username 保留 known_hosts，secret 只断会话', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const instance = await createHost(core);
    const hostId = hostRows(core)[0]!.id as string;
    const connection = db(core);

    seedHostState(core, hostId);

    // label 变化：只更新，不动 verified_at / known_hosts / grant。
    await core.rpc.call('plugins.instances.update', {
      id: instance.id,
      values: { label: '改个名字' },
    });
    expect(hostRows(core)[0]).toMatchObject({ label: '改个名字', verified_at: 1_700_000_000_000 });
    expect(
      connection.prepare('select count(*) as n from ssh_known_hosts where host_id = ?').get(hostId),
    ).toMatchObject({ n: 1 });
    expect(liveGrantRows(core, hostId)).toHaveLength(1);

    // 可选文本可以显式清空（空串 = 清空，不是「未提交」）；default_shell 清空回到远程默认。
    await core.rpc.call('plugins.instances.update', {
      id: instance.id,
      values: { tags: 'prod', notes: '运维', default_shell: '/bin/bash' },
    });
    expect(hostRows(core)[0]).toMatchObject({
      tags: 'prod',
      notes: '运维',
      default_shell: '/bin/bash',
      verified_at: 1_700_000_000_000,
    });
    await core.rpc.call('plugins.instances.update', {
      id: instance.id,
      values: { tags: '', notes: '', default_shell: '' },
    });
    expect(hostRows(core)[0]).toMatchObject({
      tags: '',
      notes: '',
      default_shell: null,
      verified_at: 1_700_000_000_000,
    });

    // host / port 变化：删 known_hosts、清 verified_at、撤 grant、断会话。
    await core.rpc.call('plugins.instances.update', {
      id: instance.id,
      values: { host: 'new.example.com', port: 2222 },
    });
    expect(hostRows(core)[0]).toMatchObject({
      host: 'new.example.com',
      port: 2222,
      verified_at: null,
    });
    expect(
      connection.prepare('select count(*) as n from ssh_known_hosts where host_id = ?').get(hostId),
    ).toMatchObject({ n: 0 });
    expect(liveGrantRows(core, hostId)).toHaveLength(0);
    const revoked = connection
      .prepare('select revoked_at from ssh_host_grants where host_id = ?')
      .all(hostId) as Array<{ revoked_at: number | null }>;
    expect(revoked.every((row) => row.revoked_at !== null)).toBe(true);

    // username 变化：known_hosts 保留、verified_at 清空、grant 撤销。
    seedHostState(core, hostId, { grantId: 'sshg_username' });
    await core.rpc.call('plugins.instances.update', {
      id: instance.id,
      values: { username: 'other' },
    });
    expect(hostRows(core)[0]).toMatchObject({ username: 'other', verified_at: null });
    expect(
      connection.prepare('select count(*) as n from ssh_known_hosts where host_id = ?').get(hostId),
    ).toMatchObject({ n: 1 });
    expect(liveGrantRows(core, hostId).filter((row) => row.id === 'sshg_username')).toHaveLength(0);

    // secret 轮换：只断会话，不撤 grant、不动 known_hosts / verified_at。
    seedHostState(core, hostId, { grantId: 'sshg_secret' });
    await core.rpc.call('plugins.instances.update', {
      id: instance.id,
      values: { private_key: ROTATED_PRIVATE_KEY },
    });
    expect(hostRows(core)[0]!.verified_at).toBe(1_700_000_000_000);
    expect(
      connection.prepare('select count(*) as n from ssh_known_hosts where host_id = ?').get(hostId),
    ).toMatchObject({ n: 1 });
    expect(liveGrantRows(core, hostId).filter((row) => row.id === 'sshg_secret')).toHaveLength(1);
    expect(
      await core.services.domain!.secrets.getValue(
        pluginInstanceSecretName(PLUGIN_ID, instance.id, 'private_key'),
      ),
    ).toBe(ROTATED_PRIVATE_KEY);
  });

  it('private_key 校验：无效私钥 / 错误口令在保存前被拒为 SSH_KEY_INVALID，不留实例行也不动旧 secret', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const invalid = {
      label: '坏密钥',
      host: 'bad.example.com',
      username: 'u',
      auth_method: 'private_key',
      private_key: 'not a private key',
    };
    await expect(createHost(core, invalid)).rejects.toMatchObject({
      code: 'SSH_KEY_INVALID',
    });
    expect(hostRows(core)).toHaveLength(0);
    expect(
      (await core.rpc.call('plugins.instances.list', { pluginId: PLUGIN_ID })) as {
        instances: unknown[];
      },
    ).toMatchObject({ instances: [] });

    const encrypted = generateUsableEncryptedEd25519('correct-passphrase');
    await expect(
      createHost(core, {
        label: '带口令密钥',
        host: 'enc.example.com',
        username: 'u',
        auth_method: 'private_key',
        private_key: encrypted,
        passphrase: 'wrong-passphrase',
      }),
    ).rejects.toMatchObject({ code: 'SSH_KEY_INVALID' });
    expect(hostRows(core)).toHaveLength(0);

    const instance = await createHost(core, {
      label: '好密钥',
      host: 'good.example.com',
      username: 'u',
      auth_method: 'private_key',
      private_key: PRIVATE_KEY,
    });
    const secretName = (key: string) => pluginInstanceSecretName(PLUGIN_ID, instance.id, key);
    await expect(
      core.rpc.call('plugins.instances.update', {
        id: instance.id,
        values: { private_key: 'garbage-key' },
      }),
    ).rejects.toMatchObject({ code: 'SSH_KEY_INVALID' });
    expect(await core.services.domain!.secrets.getValue(secretName('private_key'))).toBe(
      PRIVATE_KEY,
    );
    // 给加密私钥配错口令同样拒绝；配对口令通过。
    await expect(
      core.rpc.call('plugins.instances.update', {
        id: instance.id,
        values: { private_key: encrypted, passphrase: 'wrong-passphrase' },
      }),
    ).rejects.toMatchObject({ code: 'SSH_KEY_INVALID' });
    await expect(
      core.rpc.call('plugins.instances.update', {
        id: instance.id,
        values: { private_key: encrypted, passphrase: 'correct-passphrase' },
      }),
    ).resolves.toMatchObject({ instance: { id: instance.id } });
    expect(await core.services.domain!.secrets.getValue(secretName('private_key'))).toBe(encrypted);
  });

  it('删除实例：软删主机、清绑定 / grant / known_hosts / secrets，重复删除幂等', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const instance = await createHost(core);
    const hostId = hostRows(core)[0]!.id as string;
    seedHostState(core, hostId);

    await core.rpc.call('plugins.instances.delete', { id: instance.id });

    const row = hostRows(core)[0]!;
    expect(row.deleted_at).not.toBeNull();
    expect(row.instance_id).toBeNull();
    expect(
      db(core).prepare('select count(*) as n from ssh_host_bots where host_id = ?').get(hostId),
    ).toMatchObject({ n: 0 });
    expect(
      db(core).prepare('select count(*) as n from ssh_known_hosts where host_id = ?').get(hostId),
    ).toMatchObject({ n: 0 });
    expect(liveGrantRows(core, hostId)).toHaveLength(0);
    expect(
      await core.services.domain!.secrets.getValue(
        pluginInstanceSecretName(PLUGIN_ID, instance.id, 'private_key'),
      ),
    ).toBeNull();
    expect(
      db(core).prepare('select 1 from plugin_instances where id = ?').get(instance.id),
    ).toBeUndefined();
    // 审计留档：主机行仍在（只软删）。
    expect(hostRows(core)).toHaveLength(1);
    expect(
      (await core.rpc.call('ssh.hosts.list', undefined)) as { hosts: unknown[] },
    ).toMatchObject({ hosts: [] });

    // 幂等：实例已不存在，删除仍成功。
    await expect(
      core.rpc.call('plugins.instances.delete', { id: instance.id }),
    ).resolves.toMatchObject({ ok: true });
  });

  it('插件卸载走同一清理链路；重装不复活旧主机', async () => {
    const { core } = await setup();
    const fixture = await sshFixture();
    await install(core, fixture);
    const instance = await createHost(core);
    const hostId = hostRows(core)[0]!.id as string;
    seedHostState(core, hostId);

    await core.rpc.call('plugins.uninstall', { id: PLUGIN_ID });

    expect(hostRows(core)[0]!.deleted_at).not.toBeNull();
    expect(hostRows(core)[0]!.instance_id).toBeNull();
    expect(
      db(core).prepare('select count(*) as n from ssh_known_hosts where host_id = ?').get(hostId),
    ).toMatchObject({ n: 0 });
    expect(liveGrantRows(core, hostId)).toHaveLength(0);
    expect(
      await core.services.domain!.secrets.getValue(
        pluginInstanceSecretName(PLUGIN_ID, instance.id, 'private_key'),
      ),
    ).toBeNull();

    // 重装同一插件：旧主机不复活。
    await install(core, fixture);
    expect(liveHostRows(core)).toHaveLength(0);
    expect(
      (await core.rpc.call('ssh.hosts.list', undefined)) as { hosts: unknown[] },
    ).toMatchObject({ hosts: [] });
  });

  it('instanceCounts.ssh = live ssh_hosts 行数（创建 / 删除后变化）', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());

    const countOf = async (): Promise<number> => {
      const list = (await core.rpc.call('plugins.list', undefined)) as {
        plugins: Array<{ id: string; instanceCounts: { ssh: number } }>;
      };
      return list.plugins.find((plugin) => plugin.id === PLUGIN_ID)!.instanceCounts.ssh;
    };

    expect(await countOf()).toBe(0);
    const first = await createHost(core, { ...HOST_VALUES, label: '主机一' });
    const second = await createHost(core, { ...HOST_VALUES, label: '主机二' });
    expect(await countOf()).toBe(2);
    await core.rpc.call('plugins.instances.delete', { id: first.id });
    expect(await countOf()).toBe(1);
    await core.rpc.call('plugins.instances.delete', { id: second.id });
    expect(await countOf()).toBe(0);
  });

  it('未启用 sshOps：创建 / 更新 fail closed，ssh.hosts.list 报 SSH_UNSUPPORTED_HOST', async () => {
    const { core } = await setup({ sshOps: false });
    await install(core, await sshFixture());

    await expect(createHost(core)).rejects.toMatchObject({ code: 'SSH_UNSUPPORTED_HOST' });
    expect(hostRows(core)).toHaveLength(0);
    expect(
      (await core.rpc.call('plugins.instances.list', { pluginId: PLUGIN_ID })) as {
        instances: unknown[];
      },
    ).toMatchObject({ instances: [] });
    await expect(core.rpc.call('ssh.hosts.list', undefined)).rejects.toMatchObject({
      code: 'SSH_UNSUPPORTED_HOST',
    });
    expect(core.services.sshHosts).toBeNull();

    // 更新同样 fail closed：即便实例行存在（绕过创建的手工行），也不能静默写入。
    const instanceId = 'pli_00000000000000000000000000';
    db(core)
      .prepare(
        `insert into plugin_instances
           (id, plugin_id, kind, title, config_json, created_at, updated_at)
         values (?, ?, 'ssh-host', '手工行', '{}', 1, 1)`,
      )
      .run(instanceId, PLUGIN_ID);
    await expect(
      core.rpc.call('plugins.instances.update', {
        id: instanceId,
        values: { label: '改名' },
      }),
    ).rejects.toMatchObject({ code: 'SSH_UNSUPPORTED_HOST' });
    expect(hostRows(core)).toHaveLength(0);
  });
});
