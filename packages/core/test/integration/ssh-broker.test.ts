import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import ssh2 from 'ssh2';
import {
  SSH_COMMAND_MAX_CHARS,
  SSH_CONFIG_MAX_BYTES,
  SSH_MAX_SESSIONS,
  SSH_OUTPUT_MAX_BYTES,
  type PluginInstanceSummary,
  type SshHostTestOutput,
} from '@kepcup/shared';
import { buildPluginFixture, createTestStack, type TestStack } from '@kepcup/testkit';
import { pluginInstanceSecretName } from '../../src/plugins/instances.js';
import { rawMain } from '../support/raw-db.js';
import {
  generateTestClientKey,
  startTestSshServer,
  type TestSshServer,
} from '../support/ssh-server.js';

/**
 * D152 Phase 2A broker（65 号文档 §6 / §7）：用本地真实 ssh2 Server 覆盖设置页
 * 探测 / 信任、host key 不匹配与替换、认证失败（密码 / keyboard-interactive）、
 * 执行输出 / 退出码 / 超时 / 取消 / 输出上限、会话隔离与串行、主机身份变更断会话、
 * 连接期撤销竞态、会话上限 / 断开，以及未启用 sshOps 的 fail-closed。
 *
 * 安全断言的核心：未 pin / 不匹配时 `hostVerifier` 在认证前终止——服务器
 * `credentialAttempts` 必须为 0；凭据永不出现在事件 / 审计 / 日志里。
 */

const PLUGIN_ID = 'io.test/ssh-ops';
const PASSWORD = 'test-password';

const root = mkdtempSync(path.join(tmpdir(), 'ssh-broker-'));
const stacks: TestStack[] = [];
const servers: TestSshServer[] = [];

afterAll(async () => {
  for (const server of servers) await server.close();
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

async function newServer(options: Parameters<typeof startTestSshServer>[0] = {}) {
  const server = await startTestSshServer(options);
  servers.push(server);
  return server;
}

async function createHost(
  core: TestStack['core'],
  server: TestSshServer,
  overrides: {
    label?: string;
    username?: string;
    authMethod?: 'private_key' | 'password';
    password?: string;
    privateKey?: string;
    /** Extra sensitive / non-sensitive fields (passphrase, default_shell, tags …). */
    extra?: Record<string, unknown>;
  } = {},
): Promise<{ instanceId: string; hostId: string }> {
  const authMethod = overrides.authMethod ?? 'password';
  const values: Record<string, unknown> = {
    label: overrides.label ?? `主机 ${(fixtureCounter += 1)}`,
    host: '127.0.0.1',
    port: server.port,
    username: overrides.username ?? 'tester',
    auth_method: authMethod,
    ...overrides.extra,
  };
  if (authMethod === 'password') values.password = overrides.password ?? PASSWORD;
  else values.private_key = overrides.privateKey;
  const { instance } = (await core.rpc.call('plugins.instances.create', {
    pluginId: PLUGIN_ID,
    kind: 'ssh-host',
    values,
  })) as { instance: PluginInstanceSummary };
  return { instanceId: instance.id, hostId: await hostIdOf(core, instance.id) };
}

async function hostIdOf(core: TestStack['core'], instanceId: string): Promise<string> {
  const { hosts } = (await core.rpc.call('ssh.hosts.list', undefined)) as {
    hosts: Array<{ id: string; instanceId: string | null }>;
  };
  const host = hosts.find((candidate) => candidate.instanceId === instanceId);
  if (host === undefined) throw new Error('host row not found for instance');
  return host.id;
}

async function probe(core: TestStack['core'], hostId: string): Promise<SshHostTestOutput> {
  return (await core.rpc.call('ssh.hosts.test', { hostId })) as SshHostTestOutput;
}

/** Pins the currently presented key through the settings RPC and returns it. */
async function trustPresentedKey(
  core: TestStack['core'],
  hostId: string,
): Promise<{ keyType: string; fingerprintSha256: string }> {
  const output = await probe(core, hostId);
  const key = output.presentedKeys[0];
  if (key === undefined) throw new Error('no presented host key');
  await core.rpc.call('ssh.hosts.trustKey', {
    hostId,
    keyType: key.keyType,
    fingerprintSha256: key.fingerprintSha256,
  });
  return key;
}

/** The hop identity an approval / recheck would hand to `broker.exec`. */
async function expectedHop(
  core: TestStack['core'],
  hostId: string,
): Promise<{ hostId: string; host: string; port: number; username: string }> {
  const row = await core.services.sshHosts!.get(hostId);
  if (row === null) throw new Error('host row missing');
  return { hostId: row.id, host: row.host, port: row.port, username: row.username };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** ssh2 1.17.0 偶发生成 parseKey 拒绝的 ed25519 私钥（公钥开头 0x00 被剥掉）。 */
function usableEncryptedEd25519(passphrase: string): { private: string; public: string } {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519', {
      passphrase,
      cipher: 'aes256-gcm@openssh.com',
      rounds: 16,
    });
    const parsed = ssh2.utils.parseKey(pair.private, passphrase);
    if (!(parsed instanceof Error) && !Array.isArray(parsed)) return pair;
  }
  throw new Error('ssh2 连续生成了无法解析的加密 ed25519 私钥');
}

describe('ssh broker: settings-page host key trust', () => {
  it('unknown key: probe shows the fingerprint, sends no credentials, trusts only after user pin', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const server = await newServer({ password: PASSWORD });
    const { hostId } = await createHost(core, server);

    const first = await probe(core, hostId);
    expect(first.status).toBe('unverified');
    expect(first.needsHostKey).toBe(true);
    expect(first.errorCode).toBe('SSH_HOST_UNVERIFIED');
    expect(first.presentedKeys).toEqual([
      expect.objectContaining({ fingerprintSha256: server.hostKeyFingerprint }),
    ]);
    // The host key was rejected before ssh-userauth: not even `none` was attempted.
    expect(server.authMethods).toEqual([]);
    expect(server.credentialAttempts).toBe(0);
    // A probe is a one-shot connection: the inventory status stays disconnected.
    const beforeTrust = (await core.rpc.call('ssh.hosts.list', undefined)) as {
      hosts: Array<{ id: string; status: string }>;
    };
    expect(beforeTrust.hosts.find((host) => host.id === hostId)?.status).toBe('disconnected');

    // A wrong fingerprint is refused even though the host presents a real key.
    const presented = first.presentedKeys[0]!;
    const keysBefore = (await core.rpc.call('ssh.hosts.listKeys', { hostId })) as {
      keys: unknown[];
    };
    expect(keysBefore.keys).toHaveLength(0);
    await expect(
      core.rpc.call('ssh.hosts.trustKey', {
        hostId,
        keyType: presented.keyType,
        fingerprintSha256: 'SHA256:not-the-real-one',
      }),
    ).rejects.toMatchObject({ code: 'SSH_HOST_KEY_MISMATCH' });
    expect(server.credentialAttempts).toBe(0);

    await core.rpc.call('ssh.hosts.trustKey', {
      hostId,
      keyType: presented.keyType,
      fingerprintSha256: presented.fingerprintSha256,
    });
    const listed = (await core.rpc.call('ssh.hosts.list', undefined)) as {
      hosts: Array<{ id: string; verifiedAt: number | null }>;
    };
    expect(listed.hosts.find((host) => host.id === hostId)?.verifiedAt).not.toBeNull();
    const keys = (await core.rpc.call('ssh.hosts.listKeys', { hostId })) as {
      keys: Array<Record<string, unknown>>;
    };
    expect(keys.keys).toHaveLength(1);
    expect(keys.keys[0]).not.toHaveProperty('publicKey');

    const second = await probe(core, hostId);
    expect(second.status).toBe('ready');
    expect(second.needsHostKey).toBe(false);
    expect(server.credentialAttempts).toBeGreaterThan(0);
  });

  it('host key mismatch: no credentials sent; replaceKey re-pins and the next probe authenticates', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const firstServer = await newServer({ password: PASSWORD });
    const { hostId } = await createHost(core, firstServer);
    const firstKey = await trustPresentedKey(core, hostId);
    expect((await probe(core, hostId)).status).toBe('ready');
    const firstPort = firstServer.port;
    await firstServer.close();

    // Same host:port, different host key → real mismatch (port change would only
    // drop the pin and produce `unverified`).
    const secondServer = await newServer({ password: PASSWORD, port: firstPort });
    const mismatched = await probe(core, hostId);
    expect(mismatched.status).toBe('host_key_mismatch');
    expect(mismatched.needsHostKey).toBe(false);
    expect(mismatched.errorCode).toBe('SSH_HOST_KEY_MISMATCH');
    expect(mismatched.mismatch?.expected).toEqual([firstKey]);
    expect(mismatched.mismatch?.presented[0]?.fingerprintSha256).toBe(
      secondServer.hostKeyFingerprint,
    );
    expect(secondServer.credentialAttempts).toBe(0);

    const presented = mismatched.presentedKeys[0]!;
    await core.rpc.call('ssh.hosts.replaceKey', {
      hostId,
      keyType: presented.keyType,
      fingerprintSha256: presented.fingerprintSha256,
    });
    const afterReplace = await probe(core, hostId);
    expect(afterReplace.status).toBe('ready');
    expect(secondServer.credentialAttempts).toBeGreaterThan(0);
  });

  it('authentication failure keeps the trusted host key but reports auth_failed', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const server = await newServer({ password: PASSWORD });
    const { hostId } = await createHost(core, server, { password: 'wrong-password' });
    await trustPresentedKey(core, hostId);

    const output = await probe(core, hostId);
    expect(output.status).toBe('auth_failed');
    expect(output.errorCode).toBe('SSH_AUTH_FAILED');
    expect(output.needsHostKey).toBe(false);
    expect(output.presentedKeys).toHaveLength(1);
    expect(server.credentialAttempts).toBeGreaterThan(0);
    const listed = (await core.rpc.call('ssh.hosts.list', undefined)) as {
      hosts: Array<{ id: string; verifiedAt: number | null }>;
    };
    expect(listed.hosts.find((host) => host.id === hostId)?.verifiedAt).not.toBeNull();
  });

  it('connection failure before host key verification is a connect error, not auth_failed', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const server = await newServer({ password: PASSWORD });
    const { instanceId, hostId } = await createHost(core, server);
    // Pin + verified_at exist, so the UI previously assumed "verified".
    await trustPresentedKey(core, hostId);

    // Credential is gone AND the host is unreachable: the handshake fails before the
    // host key is presented, so nothing was verified and no auth was attempted.
    await core.services.domain!.secrets.removeValue(
      pluginInstanceSecretName(PLUGIN_ID, instanceId, 'password'),
    );
    await server.close();

    const output = await probe(core, hostId);
    expect(output.status).toBe('error');
    expect(output.status).not.toBe('auth_failed');
    expect(output.errorCode).toBe('SSH_CONNECT_FAILED');
    expect(output.presentedKeys).toEqual([]);
    expect(output.needsHostKey).toBe(false);
  });

  it('keyboard-interactive-only servers authenticate with the stored password', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const server = await newServer({
      password: 'keyboard-pass',
      keyboardInteractiveOnly: true,
    });
    const { hostId } = await createHost(core, server, { password: 'keyboard-pass' });
    await trustPresentedKey(core, hostId);
    const output = await probe(core, hostId);
    expect(output.status).toBe('ready');
    expect(server.authMethods).toContain('keyboard-interactive');
  });

  it('private_key auth works with a generated OpenSSH key', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const server = await newServer({ acceptPublicKey: true });
    const clientKey = generateTestClientKey();
    const { hostId } = await createHost(core, server, {
      authMethod: 'private_key',
      privateKey: clientKey.privateKey,
    });
    await trustPresentedKey(core, hostId);
    const output = await probe(core, hostId);
    expect(output.status).toBe('ready');
    expect(server.authMethods).toContain('publickey');
  });
});

describe('ssh broker: exec', () => {
  it('runs commands, reuses the session and reports stdout / stderr / exit code', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const server = await newServer({ password: PASSWORD });
    const { hostId } = await createHost(core, server);
    await trustPresentedKey(core, hostId);
    const broker = core.services.sshBroker!;

    const connectionsBefore = server.connections;
    const first = await broker.exec('bot_exec', hostId, 'echo hello');
    expect(first).toMatchObject({
      stdout: 'hello\n',
      stderr: '',
      code: 0,
      signal: null,
      truncated: false,
    });
    const second = await broker.exec('bot_exec', hostId, 'stderr-exit-7');
    expect(second.code).toBe(7);
    expect(second.stderr).toBe('boom\n');
    // Same (botId, hostId) session → only one server connection.
    expect(server.connections).toBe(connectionsBefore + 1);

    const cwd = await broker.exec('bot_exec', hostId, 'echo withcwd', { cwd: '/tmp' });
    expect(cwd.stdout).toBe('withcwd\n');
    expect(server.execLog.at(-1)?.command).toBe("cd '/tmp' && echo withcwd");
  });

  it('streams stdout / stderr chunks to onOutput without changing the collected result', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const server = await newServer({ password: PASSWORD });
    const { hostId } = await createHost(core, server);
    await trustPresentedKey(core, hostId);
    const broker = core.services.sshBroker!;

    const stdoutChunks: string[] = [];
    const first = await broker.exec('bot_stream', hostId, 'echo streamed', {
      onOutput: (chunk) => stdoutChunks.push(chunk),
    });
    expect(first.stdout).toBe('streamed\n');
    expect(first.truncated).toBe(false);
    expect(stdoutChunks.join('')).toBe('streamed\n');

    const stderrChunks: string[] = [];
    const second = await broker.exec('bot_stream', hostId, 'stderr-exit-7', {
      onOutput: (chunk) => stderrChunks.push(chunk),
    });
    expect(second.stderr).toBe('boom\n');
    expect(second.code).toBe(7);
    expect(stderrChunks.join('')).toBe('boom\n');

    // A throwing progress consumer must never break execution or the result.
    const resilient = await broker.exec('bot_stream', hostId, 'echo resilient', {
      onOutput: () => {
        throw new Error('activity line failed');
      },
    });
    expect(resilient.stdout).toBe('resilient\n');
    expect(resilient.code).toBe(0);
  });

  it('exec refuses unpinned hosts / missing pins before any authentication attempt', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const server = await newServer({ password: PASSWORD });
    const { hostId } = await createHost(core, server);
    const broker = core.services.sshBroker!;

    // verified_at NULL: rejected locally, never connects.
    await expect(broker.exec('bot_unpinned', hostId, 'echo nope')).rejects.toMatchObject({
      code: 'SSH_HOST_UNVERIFIED',
    });
    expect(server.authMethods).toEqual([]);
    expect(server.execLog).toEqual([]);

    // Pin first, then delete the pin behind our back: verified_at is still set, so the
    // broker connects and the hostVerifier rejects BEFORE ssh-userauth.
    await trustPresentedKey(core, hostId);
    rawMain(core.services).prepare('delete from ssh_known_hosts where host_id = ?').run(hostId);
    await expect(broker.exec('bot_unpinned', hostId, 'echo nope2')).rejects.toMatchObject({
      code: 'SSH_HOST_UNVERIFIED',
    });
    expect(server.authMethods).toEqual([]);
    expect(server.execLog).toEqual([]);
  });

  it('enforces timeout bounds, output limit (without output in the error) and keeps the session usable', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const server = await newServer({ password: PASSWORD });
    const { hostId } = await createHost(core, server);
    await trustPresentedKey(core, hostId);
    const broker = core.services.sshBroker!;

    await expect(
      broker.exec('bot_limits', hostId, 'x'.repeat(SSH_COMMAND_MAX_CHARS + 1)),
    ).rejects.toMatchObject({ code: 'SSH_COMMAND_TOO_LONG' });

    // Timeouts below 1000ms are clamped to 1000ms: sleep-300 must still succeed.
    const short = await broker.exec('bot_limits', hostId, 'sleep-300', { timeoutMs: 10 });
    expect(short.code).toBe(0);
    // Non-finite timeout falls back to the default instead of firing immediately.
    const nonFinite = await broker.exec('bot_limits', hostId, 'echo finite', {
      timeoutMs: Number.NaN,
    });
    expect(nonFinite.stdout).toBe('finite\n');

    const started = Date.now();
    await expect(
      broker.exec('bot_limits', hostId, 'sleep-5000', { timeoutMs: 1_000 }),
    ).rejects.toMatchObject({ code: 'SSH_TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(4_000);

    const outputFailure = (await broker.exec('bot_limits', hostId, 'emit-big').then(
      () => null,
      (error: unknown) => error,
    )) as {
      code?: string;
      details?: { truncated?: boolean; outputBytes?: number; stdout?: string; stderr?: string };
    } | null;
    expect(outputFailure?.code).toBe('SSH_OUTPUT_LIMIT');
    expect(outputFailure?.details?.truncated).toBe(true);
    expect(outputFailure?.details?.outputBytes).toBeGreaterThanOrEqual(SSH_OUTPUT_MAX_BYTES);
    // Raw remote output must never be part of the AppError.
    expect(outputFailure?.details).not.toHaveProperty('stdout');
    expect(outputFailure?.details).not.toHaveProperty('stderr');

    const controller = new AbortController();
    const cancelled = broker.exec('bot_limits', hostId, 'sleep-800', {
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 100);
    await expect(cancelled).rejects.toMatchObject({
      code: 'SSH_TIMEOUT',
      details: expect.objectContaining({ cancelled: true }),
    });

    // A destroyed channel must not poison the reusable session.
    const after = await broker.exec('bot_limits', hostId, 'echo after');
    expect(after.stdout).toBe('after\n');
    expect(after.code).toBe(0);
  });

  it('aborts a queued exec without connecting it', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const server = await newServer({ password: PASSWORD });
    const { hostId } = await createHost(core, server);
    await trustPresentedKey(core, hostId);
    const broker = core.services.sshBroker!;

    const first = broker.exec('bot_queued_abort', hostId, 'serial-400');
    const controller = new AbortController();
    const queued = broker.exec('bot_queued_abort', hostId, 'echo never-ran', {
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    // Attach the rejection handler immediately so the aborted queue entry never
    // surfaces as an unhandled rejection while the first command runs.
    const queuedOutcome = queued.then(
      () => null,
      (error: unknown) => error as { code?: string; details?: { cancelled?: boolean } },
    );
    setTimeout(() => controller.abort(), 50);
    await first;
    const queuedError = await queuedOutcome;
    expect(queuedError?.code).toBe('SSH_TIMEOUT');
    expect(queuedError?.details?.cancelled).toBe(true);
    expect(server.execLog.some((entry) => entry.command === 'echo never-ran')).toBe(false);
  });

  it('credential edits drop the live session and reconnect with the new secret', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const server = await newServer({ password: PASSWORD });
    const { instanceId, hostId } = await createHost(core, server, {
      extra: { passphrase: 'initial-passphrase' },
    });
    await trustPresentedKey(core, hostId);
    const broker = core.services.sshBroker!;

    expect((await broker.exec('bot_credential', hostId, 'echo first')).stdout).toBe('first\n');
    expect(broker.statusOf(hostId)).toBe('ready');

    await core.rpc.call('plugins.instances.update', {
      id: instanceId,
      values: { password: 'wrong-password' },
    });
    expect(broker.statusOf(hostId)).toBe('disconnected');
    await expect(broker.exec('bot_credential', hostId, 'echo bad')).rejects.toMatchObject({
      code: 'SSH_AUTH_FAILED',
    });

    await core.rpc.call('plugins.instances.update', {
      id: instanceId,
      values: { password: PASSWORD },
    });
    expect((await broker.exec('bot_credential', hostId, 'echo second')).stdout).toBe('second\n');

    // Explicitly clearing an unused sensitive field is also a credential edit: the
    // session must drop and the next command reconnect.
    await core.rpc.call('plugins.instances.update', {
      id: instanceId,
      values: {},
      clearSecrets: ['passphrase'],
    });
    expect(broker.statusOf(hostId)).toBe('disconnected');
    expect((await broker.exec('bot_credential', hostId, 'echo third')).stdout).toBe('third\n');
  });

  it('non-credential edits keep the live session (§5.4)', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const server = await newServer({ password: PASSWORD });
    const { instanceId, hostId } = await createHost(core, server);
    await trustPresentedKey(core, hostId);
    const broker = core.services.sshBroker!;

    await broker.exec('bot_meta', hostId, 'echo keep');
    expect(broker.statusOf(hostId)).toBe('ready');

    await core.rpc.call('plugins.instances.update', {
      id: instanceId,
      values: {
        label: '改名后的主机',
        tags: 'prod,db',
        notes: 'notes changed',
        default_shell: '/bin/bash',
      },
    });
    // Label / tags / notes / default_shell are not credentials: session survives and
    // the next command reuses the same server connection.
    expect(broker.statusOf(hostId)).toBe('ready');
    const connections = server.connections;
    expect((await broker.exec('bot_meta', hostId, 'echo again')).stdout).toBe('again\n');
    expect(server.connections).toBe(connections);
  });

  it('isolates sessions per bot and serializes concurrent exec on the same session', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const server = await newServer({ password: PASSWORD });
    const { hostId } = await createHost(core, server);
    await trustPresentedKey(core, hostId);
    const broker = core.services.sshBroker!;

    const before = server.connections;
    await broker.exec('bot_one', hostId, 'echo one');
    expect(server.connections).toBe(before + 1);
    await broker.exec('bot_two', hostId, 'echo two');
    expect(server.connections).toBe(before + 2);

    // Same bot, two concurrent calls: the broker runs them one after another.
    const serialLogStart = server.execLog.length;
    const serialConnections = server.connections;
    const [slow, fast] = await Promise.all([
      broker.exec('bot_serial', hostId, 'serial-120'),
      broker.exec('bot_serial', hostId, 'serial-80'),
    ]);
    expect(slow.stdout).toBe('serial-ok\n');
    expect(fast.stdout).toBe('serial-ok\n');
    expect(server.connections).toBe(serialConnections + 1);
    const entries = server.execLog.slice(serialLogStart);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.command).toBe('serial-120');
    expect(entries[1]?.command).toBe('serial-80');
    expect(entries[1]!.startedAt).toBeGreaterThanOrEqual(entries[0]!.endedAt!);
  });

  it('host address change drops the live session and clears verified_at', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const server = await newServer({ password: PASSWORD });
    const { instanceId, hostId } = await createHost(core, server);
    await trustPresentedKey(core, hostId);
    const broker = core.services.sshBroker!;

    const statuses: string[] = [];
    const off = core.onEvent('ssh.host_status', (payload) => {
      if (payload.hostId === hostId) statuses.push(`${payload.botId ?? 'null'}:${payload.status}`);
    });
    await broker.exec('bot_identity', hostId, 'echo before');
    expect(broker.statusOf(hostId)).toBe('ready');

    // host/port change: delete known_hosts, clear verified_at, drop sessions.
    await core.rpc.call('plugins.instances.update', {
      id: instanceId,
      values: { host: 'localhost' },
    });
    off();

    expect(broker.statusOf(hostId)).not.toBe('ready');
    expect(statuses).toContain('bot_identity:disconnected');
    const listed = (await core.rpc.call('ssh.hosts.list', undefined)) as {
      hosts: Array<{ id: string; verifiedAt: number | null }>;
    };
    expect(listed.hosts.find((host) => host.id === hostId)?.verifiedAt).toBeNull();
  });
});

describe('ssh broker: revocation race', () => {
  it('never runs a command when the host is edited while the handshake is in flight', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const server = await newServer({ password: PASSWORD, authDelayMs: 500 });
    const { instanceId, hostId } = await createHost(core, server);
    await trustPresentedKey(core, hostId);
    const broker = core.services.sshBroker!;

    const attemptsBefore = server.authMethods.length;
    const outcome = broker.exec('bot_race', hostId, 'echo should-not-run').then(
      () => null,
      (error: unknown) => error as { code?: string },
    );
    // The client has sent the (old) password; the server accepts it only after 500ms.
    await waitFor(() => server.authMethods.slice(attemptsBefore).includes('password'));
    await core.rpc.call('plugins.instances.update', {
      id: instanceId,
      values: { password: 'new-password' },
    });

    expect((await outcome)?.code).toBe('SSH_CONNECT_FAILED');
    expect(server.execLog.some((entry) => entry.command === 'echo should-not-run')).toBe(false);
    expect(broker.statusOf(hostId)).toBe('disconnected');
  });
});

describe('ssh broker: session lifecycle', () => {
  it('fails closed at SSH_MAX_SESSIONS and frees the cap on disconnectHost', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const server = await newServer({ password: PASSWORD });
    const { hostId } = await createHost(core, server);
    await trustPresentedKey(core, hostId);
    const broker = core.services.sshBroker!;

    for (let index = 0; index < SSH_MAX_SESSIONS; index += 1) {
      const result = await broker.exec(`bot_cap_${index}`, hostId, 'echo s');
      expect(result.stdout).toBe('s\n');
    }
    await expect(broker.exec('bot_cap_overflow', hostId, 'echo nope')).rejects.toMatchObject({
      code: 'SSH_CONNECT_FAILED',
    });
    expect(server.execLog.some((entry) => entry.command === 'echo nope')).toBe(false);

    await broker.disconnectHost(hostId);
    expect(broker.statusOf(hostId)).toBe('disconnected');
    const after = await broker.exec('bot_cap_overflow', hostId, 'echo after');
    expect(after.stdout).toBe('after\n');
  }, 30_000);

  it('disconnectAll closes every bot session', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const server = await newServer({ password: PASSWORD });
    const { hostId } = await createHost(core, server);
    await trustPresentedKey(core, hostId);
    const broker = core.services.sshBroker!;

    const statuses: string[] = [];
    const off = core.onEvent('ssh.host_status', (payload) => {
      if (payload.hostId === hostId) statuses.push(`${payload.botId ?? 'null'}:${payload.status}`);
    });
    await broker.exec('bot_all_a', hostId, 'echo a');
    await broker.exec('bot_all_b', hostId, 'echo b');
    expect(broker.statusOf(hostId)).toBe('ready');

    await broker.disconnectAll();
    off();
    expect(broker.statusOf(hostId)).toBe('disconnected');
    expect(statuses).toContain('bot_all_a:disconnected');
    expect(statuses).toContain('bot_all_b:disconnected');

    // A later call opens a fresh connection.
    const connections = server.connections;
    expect((await broker.exec('bot_all_a', hostId, 'echo again')).stdout).toBe('again\n');
    expect(server.connections).toBe(connections + 1);
  });
});

describe('ssh broker: secret invariants', () => {
  it('keeps passwords / private keys / passphrases out of events, audit and logs', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());

    const passwordServer = await newServer({ password: PASSWORD });
    const passwordHost = await createHost(core, passwordServer, {
      extra: { passphrase: 'stored-passphrase-value' },
    });
    await trustPresentedKey(core, passwordHost.hostId);

    const encrypted = usableEncryptedEd25519('key-passphrase-value');
    const keyServer = await newServer({ acceptPublicKey: true });
    const keyHost = await createHost(core, keyServer, {
      authMethod: 'private_key',
      privateKey: encrypted.private,
      extra: { passphrase: 'key-passphrase-value' },
    });
    await trustPresentedKey(core, keyHost.hostId);

    const wrongServer = await newServer({ password: PASSWORD });
    const wrongHost = await createHost(core, wrongServer, { password: 'wrong-password' });
    await trustPresentedKey(core, wrongHost.hostId);

    const swapA = await newServer({ password: PASSWORD });
    const swapHost = await createHost(core, swapA);
    await trustPresentedKey(core, swapHost.hostId);
    const swapPort = swapA.port;
    await swapA.close();
    await newServer({ password: PASSWORD, port: swapPort });

    const events: string[] = [];
    core.onEvent('ssh.host_status', (payload) => events.push(JSON.stringify(payload)));
    const auditSpy = vi.spyOn(core.services.domain!.audit, 'recordSystem');
    const infoSpy = vi.spyOn(core.services.logger, 'info');
    const warnSpy = vi.spyOn(core.services.logger, 'warn');

    const broker = core.services.sshBroker!;
    await broker.exec('bot_secret', passwordHost.hostId, 'echo ok'); // reads password
    await broker.exec('bot_secret', keyHost.hostId, 'echo key-ok'); // reads key + passphrase
    await probe(core, wrongHost.hostId); // auth_failed (reads wrong password)
    await probe(core, swapHost.hostId); // host_key_mismatch

    const actions = auditSpy.mock.calls.map((call) => call[0]);
    expect(actions).toContain('ssh_connect');
    expect(actions).toContain('ssh_connect_failed');
    expect(actions).toContain('ssh_host_key_mismatch');

    const serialized = [
      ...events,
      ...auditSpy.mock.calls.map((call) => JSON.stringify(call)),
      ...infoSpy.mock.calls.map((call) => JSON.stringify(call)),
      ...warnSpy.mock.calls.map((call) => JSON.stringify(call)),
    ].join('\n');
    const keyChunk = encrypted.private.split('\n')[1] ?? '';
    expect(keyChunk.length).toBeGreaterThan(20);
    for (const secret of [
      PASSWORD,
      'wrong-password',
      'key-passphrase-value',
      'stored-passphrase-value',
      encrypted.private,
      keyChunk,
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });
});

describe('ssh broker: ProxyJump chains (D152 Phase 5A)', () => {
  it('connects through a jump host: per-hop trust, forwardOut and exec on the final host', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const jump = await newServer({ password: PASSWORD, allowDirectTcpip: true });
    const final = await newServer({ password: PASSWORD });
    const jumpHost = await createHost(core, jump, { label: '跳板机' });
    const finalHost = await createHost(core, final, { label: '目标机' });
    await trustPresentedKey(core, jumpHost.hostId);
    await trustPresentedKey(core, finalHost.hostId);
    await core.rpc.call('ssh.hosts.setJumps', {
      hostId: finalHost.hostId,
      jumpHostIds: [jumpHost.hostId],
    });

    // Settings-page test follows the chain and authenticates on the final host.
    const tested = await probe(core, finalHost.hostId);
    expect(tested.status).toBe('ready');

    const broker = core.services.sshBroker!;
    const result = await broker.exec('bot_jump', finalHost.hostId, 'echo via-jump');
    expect(result).toMatchObject({ stdout: 'via-jump\n', code: 0 });
    // The command ran on the FINAL host; the jump only forwarded a TCP channel.
    expect(final.execLog.map((entry) => entry.command)).toEqual(['echo via-jump']);
    expect(jump.execLog).toEqual([]);
    expect(jump.tcpipLog).toEqual(
      expect.arrayContaining([expect.objectContaining({ destPort: final.port })]),
    );
    expect(await core.services.sshHosts!.listJumps(finalHost.hostId)).toEqual([jumpHost.hostId]);

    // Re-trusting the JUMP host must also drop sessions that go THROUGH it
    // (the old tunnel was authenticated under the old trust root).
    await trustPresentedKey(core, jumpHost.hostId);
    expect(core.services.sshBroker!.statusOf(finalHost.hostId)).toBe('disconnected');
  });

  it('fails before any authentication when the jump host is not trusted', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const jump = await newServer({ password: PASSWORD, allowDirectTcpip: true });
    const final = await newServer({ password: PASSWORD });
    const jumpHost = await createHost(core, jump, { label: '未信任跳板' });
    const finalHost = await createHost(core, final, { label: '目标机' });
    await trustPresentedKey(core, finalHost.hostId);
    await core.rpc.call('ssh.hosts.setJumps', {
      hostId: finalHost.hostId,
      jumpHostIds: [jumpHost.hostId],
    });

    await expect(
      core.services.sshBroker!.exec('bot_jump_untrusted', finalHost.hostId, 'echo nope'),
    ).rejects.toMatchObject({ code: 'SSH_HOST_UNVERIFIED' });
    expect(jump.credentialAttempts).toBe(0);
    expect(final.credentialAttempts).toBe(0);
    expect(final.execLog).toEqual([]);

    const tested = await probe(core, finalHost.hostId);
    expect(tested.status).toBe('unverified');
    expect(tested.errorCode).toBe('SSH_HOST_UNVERIFIED');
    expect(tested.needsHostKey).toBe(false);
    // 跳板失败只标失败跳点，不把跳板的 presented key 当成最终主机的可信任材料。
    expect(tested.failedHop).toEqual({ hostId: jumpHost.hostId, label: '未信任跳板' });
    expect(tested.presentedKeys).toEqual([]);
    expect(tested.mismatch).toBeUndefined();
  });

  it('fails with SSH_HOST_KEY_MISMATCH on a re-keyed jump host and never touches the final host', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const jump = await newServer({ password: PASSWORD, allowDirectTcpip: true });
    const final = await newServer({ password: PASSWORD });
    const jumpHost = await createHost(core, jump, { label: '跳板机' });
    const finalHost = await createHost(core, final, { label: '目标机' });
    await trustPresentedKey(core, jumpHost.hostId);
    await trustPresentedKey(core, finalHost.hostId);
    await core.rpc.call('ssh.hosts.setJumps', {
      hostId: finalHost.hostId,
      jumpHostIds: [jumpHost.hostId],
    });
    const auditSpy = vi.spyOn(core.services.domain!.audit, 'recordSystem');

    // Same host:port, different host key: the jump's own pin no longer matches.
    const jumpPort = jump.port;
    await jump.close();
    await newServer({ password: PASSWORD, port: jumpPort, allowDirectTcpip: true });

    await expect(
      core.services.sshBroker!.exec('bot_jump_mismatch', finalHost.hostId, 'echo nope'),
    ).rejects.toMatchObject({ code: 'SSH_HOST_KEY_MISMATCH' });
    expect(final.execLog).toEqual([]);
    expect(final.credentialAttempts).toBe(0);
    const failed = auditSpy.mock.calls.find((call) => call[0] === 'ssh_connect_failed');
    expect(failed?.[1]).toMatchObject({ jumpHostId: jumpHost.hostId });

    const tested = await probe(core, finalHost.hostId);
    expect(tested.errorCode).toBe('SSH_HOST_KEY_MISMATCH');
    expect(tested.failedHop).toEqual({ hostId: jumpHost.hostId, label: '跳板机' });
    expect(tested.presentedKeys).toEqual([]);
    expect(tested.mismatch).toBeUndefined();
    expect(tested.needsHostKey).toBe(false);
  });

  it('maps a vanished jump host to SSH_JUMP_INVALID', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const jump = await newServer({ password: PASSWORD, allowDirectTcpip: true });
    const final = await newServer({ password: PASSWORD });
    const jumpHost = await createHost(core, jump, { label: '跳板机' });
    const finalHost = await createHost(core, final, { label: '目标机' });
    await trustPresentedKey(core, finalHost.hostId);
    await core.rpc.call('ssh.hosts.setJumps', {
      hostId: finalHost.hostId,
      jumpHostIds: [jumpHost.hostId],
    });
    // Simulate a row that disappears behind the service's back (the delete API would
    // refuse while referenced): soft delete the jump host without touching the edge.
    rawMain(core.services)
      .prepare('update ssh_hosts set deleted_at = ? where id = ?')
      .run(core.services.clock.now(), jumpHost.hostId);

    await expect(
      core.services.sshBroker!.exec('bot_jump_gone', finalHost.hostId, 'echo nope'),
    ).rejects.toMatchObject({ code: 'SSH_JUMP_INVALID' });
    expect(final.execLog).toEqual([]);
  });

  it('a chain rewrite during a delayed handshake never executes on the old route', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const jumpA = await newServer({ password: PASSWORD, allowDirectTcpip: true });
    const jumpB = await newServer({ password: PASSWORD, allowDirectTcpip: true });
    // Delay the final host's auth decision so the rewrite lands mid-handshake.
    const final = await newServer({ password: PASSWORD, authDelayMs: 400 });
    const jumpAHost = await createHost(core, jumpA, { label: '跳板 A' });
    const jumpBHost = await createHost(core, jumpB, { label: '跳板 B' });
    const finalHost = await createHost(core, final, { label: '目标机' });
    await trustPresentedKey(core, jumpAHost.hostId);
    await trustPresentedKey(core, jumpBHost.hostId);
    await trustPresentedKey(core, finalHost.hostId);
    await core.rpc.call('ssh.hosts.setJumps', {
      hostId: finalHost.hostId,
      jumpHostIds: [jumpAHost.hostId],
    });

    const attemptsBefore = final.credentialAttempts;
    const broker = core.services.sshBroker!;
    const expected = [await expectedHop(core, jumpAHost.hostId)];
    const running = broker
      .exec('bot_chain_race', finalHost.hostId, 'echo race', { expectedChain: expected })
      .then(
        () => null,
        (error: unknown) => error,
      );
    await waitFor(() => final.credentialAttempts > attemptsBefore);
    await core.rpc.call('ssh.hosts.setJumps', {
      hostId: finalHost.hostId,
      jumpHostIds: [jumpBHost.hostId],
    });

    expect(await running).toMatchObject({ code: 'SSH_GRANT_INVALID' });
  }, 60_000);

  it('drops the session when an intermediate jump dies after ready', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const jump = await newServer({ password: PASSWORD, allowDirectTcpip: true });
    const final = await newServer({ password: PASSWORD });
    const jumpHost = await createHost(core, jump, { label: '跳板机' });
    const finalHost = await createHost(core, final, { label: '目标机' });
    await trustPresentedKey(core, jumpHost.hostId);
    await trustPresentedKey(core, finalHost.hostId);
    await core.rpc.call('ssh.hosts.setJumps', {
      hostId: finalHost.hostId,
      jumpHostIds: [jumpHost.hostId],
    });
    const broker = core.services.sshBroker!;
    await broker.exec('bot_jump_dies', finalHost.hostId, 'echo alive');
    expect(broker.statusOf(finalHost.hostId)).toBe('ready');

    // The jump server (and therefore the tunnel) goes away: the intermediate
    // client's close handler must take the whole session down, not just log.
    await jump.close();
    await waitFor(() => broker.statusOf(finalHost.hostId) === 'disconnected', 45_000);
  }, 60_000);

  it('never reuses a live session whose chain differs from the expected chain', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const jumpA = await newServer({ password: PASSWORD, allowDirectTcpip: true });
    const jumpB = await newServer({ password: PASSWORD, allowDirectTcpip: true });
    const final = await newServer({ password: PASSWORD });
    const jumpAHost = await createHost(core, jumpA, { label: '跳板 A' });
    const jumpBHost = await createHost(core, jumpB, { label: '跳板 B' });
    const finalHost = await createHost(core, final, { label: '目标机' });
    await trustPresentedKey(core, jumpAHost.hostId);
    await trustPresentedKey(core, jumpBHost.hostId);
    await trustPresentedKey(core, finalHost.hostId);
    await core.rpc.call('ssh.hosts.setJumps', {
      hostId: finalHost.hostId,
      jumpHostIds: [jumpAHost.hostId],
    });

    const broker = core.services.sshBroker!;
    await broker.exec('bot_chain_reuse', finalHost.hostId, 'echo first', {
      expectedChain: [await expectedHop(core, jumpAHost.hostId)],
    });
    expect(broker.statusOf(finalHost.hostId)).toBe('ready');

    // Same jump id, changed connection identity (out-of-band, bypassing setJumps
    // and its teardown): the expected chain (read from the DB) matches the DB but
    // not the identity the live session was opened with.
    rawMain(core.services)
      .prepare('update ssh_hosts set username = ? where id = ?')
      .run('renamed', jumpAHost.hostId);
    await expect(
      broker.exec('bot_chain_reuse', finalHost.hostId, 'echo second', {
        expectedChain: [await expectedHop(core, jumpAHost.hostId)],
      }),
    ).rejects.toMatchObject({ code: 'SSH_GRANT_INVALID' });
    expect(final.execLog.map((entry) => entry.command)).toEqual(['echo first']);
    expect(broker.statusOf(finalHost.hostId)).toBe('disconnected');

    // Reconnect under the new identity, then rewrite the edge to B: the session
    // is on A while the expected route is B.
    const renamed = [await expectedHop(core, jumpAHost.hostId)];
    await broker.exec('bot_chain_reuse', finalHost.hostId, 'echo second', {
      expectedChain: renamed,
    });
    expect(broker.statusOf(finalHost.hostId)).toBe('ready');
    rawMain(core.services)
      .prepare('update ssh_host_jumps set jump_host_id = ? where host_id = ? and position = 0')
      .run(jumpBHost.hostId, finalHost.hostId);
    await expect(
      broker.exec('bot_chain_reuse', finalHost.hostId, 'echo third', {
        expectedChain: [await expectedHop(core, jumpBHost.hostId)],
      }),
    ).rejects.toMatchObject({ code: 'SSH_GRANT_INVALID' });
    expect(final.execLog.map((entry) => entry.command)).toEqual(['echo first', 'echo second']);
    expect(broker.statusOf(finalHost.hostId)).toBe('disconnected');
  }, 60_000);
});

describe('ssh host RPC gates', () => {
  it('setJumps / listJumps: validates ids and round-trips a live jump chain', async () => {
    const { core } = await setup();
    await install(core, await sshFixture());
    const server = await newServer({ password: PASSWORD });
    const { hostId } = await createHost(core, server);
    const jumpHost = await createHost(core, await newServer({ password: PASSWORD }));

    await expect(
      core.rpc.call('ssh.hosts.setJumps', { hostId: 'ssh_missing', jumpHostIds: [] }),
    ).rejects.toMatchObject({ code: 'SSH_HOST_UNKNOWN' });
    // Unknown / deleted jump ids are SSH_JUMP_INVALID (not "unsupported" anymore).
    await expect(
      core.rpc.call('ssh.hosts.setJumps', {
        hostId,
        jumpHostIds: ['ssh_jump_missing'],
      }),
    ).rejects.toMatchObject({ code: 'SSH_JUMP_INVALID' });
    await expect(
      core.rpc.call('ssh.hosts.setJumps', { hostId, jumpHostIds: [jumpHost.hostId] }),
    ).resolves.toEqual({ ok: true });
    await expect(core.rpc.call('ssh.hosts.listJumps', { hostId })).resolves.toEqual({
      hostIds: [jumpHost.hostId],
    });
    await expect(core.rpc.call('ssh.hosts.setJumps', { hostId, jumpHostIds: [] })).resolves.toEqual(
      { ok: true },
    );
    await expect(core.rpc.call('ssh.hosts.listJumps', { hostId })).resolves.toEqual({
      hostIds: [],
    });
  });

  it('ssh ops disabled: test / trustKey / replaceKey / listKeys / setJumps fail closed', async () => {
    const { core } = await setup({ sshOps: false });
    const hostId = 'ssh_unused';
    const key = { hostId, keyType: 'ssh-rsa', fingerprintSha256: 'SHA256:x' };
    await expect(core.rpc.call('ssh.hosts.test', { hostId })).rejects.toMatchObject({
      code: 'SSH_UNSUPPORTED_HOST',
    });
    await expect(core.rpc.call('ssh.hosts.trustKey', key)).rejects.toMatchObject({
      code: 'SSH_UNSUPPORTED_HOST',
    });
    await expect(core.rpc.call('ssh.hosts.replaceKey', key)).rejects.toMatchObject({
      code: 'SSH_UNSUPPORTED_HOST',
    });
    await expect(core.rpc.call('ssh.hosts.listKeys', { hostId })).rejects.toMatchObject({
      code: 'SSH_UNSUPPORTED_HOST',
    });
    await expect(
      core.rpc.call('ssh.hosts.setJumps', { hostId, jumpHostIds: [] }),
    ).rejects.toMatchObject({ code: 'SSH_UNSUPPORTED_HOST' });
    await expect(core.rpc.call('ssh.hosts.listJumps', { hostId })).rejects.toMatchObject({
      code: 'SSH_UNSUPPORTED_HOST',
    });
    await expect(
      core.rpc.call('ssh.hosts.parseConfig', { path: path.join(root, 'no-config') }),
    ).rejects.toMatchObject({ code: 'SSH_UNSUPPORTED_HOST' });
  });
});

describe('ssh.hosts.parseConfig (D152 Phase 5C)', () => {
  it('reads the chosen file read-only: candidates only, audit keeps path + counts', async () => {
    const { core } = await setup();
    const keyPath = path.join(root, `id_config_${(fixtureCounter += 1)}`);
    writeFileSync(keyPath, '-----BEGIN OPENSSH PRIVATE KEY-----\nSECRETKEYMATERIAL\n', {
      mode: 0o600,
    });
    const configPath = path.join(root, `config_${(fixtureCounter += 1)}`);
    writeFileSync(
      configPath,
      [
        'Host prod',
        'HostName prod.example.com',
        'User deploy',
        `IdentityFile ${keyPath}`,
        '',
        'Host skipped',
        'HostName skipped.example.com',
        'User deploy',
        'StrictHostKeyChecking no',
        '',
        'Host *',
        'User nobody',
      ].join('\n'),
    );

    const output = (await core.rpc.call('ssh.hosts.parseConfig', { path: configPath })) as {
      candidates: Array<Record<string, unknown>>;
    };
    expect(output).toEqual({
      candidates: [
        {
          alias: 'prod',
          label: 'prod',
          host: 'prod.example.com',
          port: 22,
          username: 'deploy',
          identityFileHint: keyPath,
        },
      ],
    });
    // Read-only: the key file is never read, so its material cannot appear anywhere.
    expect(JSON.stringify(output)).not.toContain('SECRETKEYMATERIAL');

    const rows = rawMain(core.services)
      .prepare("select detail_json from audit_log where action = 'ssh_config_import_parsed'")
      .all() as Array<{ detail_json: string }>;
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.detail_json)).toEqual({
      path: configPath,
      count: 1,
      ignored: 1,
    });
    expect(rows[0]!.detail_json).not.toContain('SECRETKEYMATERIAL');
  });

  it('rejects missing paths with NOT_FOUND and directories with INVALID_INPUT', async () => {
    const { core } = await setup();
    await expect(
      core.rpc.call('ssh.hosts.parseConfig', {
        path: path.join(root, `missing-config_${(fixtureCounter += 1)}`),
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(core.rpc.call('ssh.hosts.parseConfig', { path: root })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('rejects files over the 256 KiB input limit before parsing', async () => {
    const { core } = await setup();
    const bigPath = path.join(root, `big-config_${(fixtureCounter += 1)}`);
    writeFileSync(bigPath, '#'.repeat(SSH_CONFIG_MAX_BYTES + 1));
    await expect(core.rpc.call('ssh.hosts.parseConfig', { path: bigPath })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  // Windows symlink creation may require extra privileges; the rule itself is covered
  // on macOS / Linux CI.
  it.skipIf(process.platform === 'win32')(
    'rejects a symlinked ssh_config instead of following it',
    async () => {
      const { core } = await setup();
      const target = path.join(root, `symlink-target_${(fixtureCounter += 1)}`);
      writeFileSync(target, 'Host via-link\nHostName link.example.com\nUser deploy\n');
      const link = path.join(root, `symlink-config_${(fixtureCounter += 1)}`);
      symlinkSync(target, link);
      await expect(core.rpc.call('ssh.hosts.parseConfig', { path: link })).rejects.toMatchObject({
        code: 'INVALID_INPUT',
      });
    },
  );
});
