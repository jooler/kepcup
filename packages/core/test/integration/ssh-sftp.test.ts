import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type {
  Approval,
  PluginInstanceSummary,
  SshGrantSummary,
  SshHostTestOutput,
} from '@kepcup/shared';
import { SSH_SFTP_MAX_FILE_BYTES, SSH_SFTP_TRANSFER_DIR } from '@kepcup/shared';
import {
  buildPluginFixture,
  createTestStack,
  makeBot,
  openDirect,
  sendBatch,
  step,
  viaTask,
  waitForRun,
  type TestStack,
} from '@kepcup/testkit';

import type { RunIdentity } from '../../src/agent/types.js';
import { workspacePathFor } from '../../src/infra/paths.js';
import type { SshSftpServiceDeps } from '../../src/ssh/sftp-service.js';
import {
  SshSftpService,
  safeDownloadBaseName,
  sshSftpGrantHash,
} from '../../src/ssh/sftp-service.js';
import { SSH_OPS_PLUGIN_ID } from '../../src/ssh/fence.js';
import { rawMain } from '../support/raw-db.js';
import { startTestSshServer, type TestSshServer } from '../support/ssh-server.js';

/**
 * D152 Phase 5B SFTP（65 号文档 §8 / §9 / §15 P1 / §16.2）：
 * 真实 ssh2 Server（内存 SFTP 子系统）+ TestStack + 审批卡。覆盖：
 *
 * 1. list 只读、无审批、审计只有 path / entryCount（不含文件名 / 内容）；
 * 2. read 首次建 ssh_sftp 卡 → 批准 → 下载到 `<workspace>/.ssh-transfers/<runId>/`，
 *    内容正确、0600、审计；
 * 3. conversation grant 同路径第二次免卡；换路径仍卡；root 不给 grant；污点无视 grant；
 * 4. 超过 32 MiB 的远端文件在出卡前拒绝，不产生部分文件；
 * 5. write 只接受 workspace 内的普通文件；批准后上传；overwrite=false 已存在拒绝；
 *    overwrite=true 覆盖成功；workspace 外 / 符号链接逃逸拒绝；
 * 6. 决策后主机更新 / 断绑 → SSH_GRANT_INVALID，不传输；
 * 7. 未绑定 / 插件停用 / 未验证 / network none → 拒绝；
 * 8. 审计 / 工具结果不含文件内容或密钥。
 */

const PASSWORD = 'test-password';
const KNOWN_SECRET = 'sftp-super-secret-123';
const ROOT = mkdtempSync(path.join(tmpdir(), 'ssh-sftp-'));

afterAll(async () => {
  for (const harness of harnesses.splice(0)) {
    for (const server of harness.servers.splice(0)) await server.close();
    await harness.stack.cleanup();
  }
  rmSync(ROOT, { recursive: true, force: true });
});

interface Harness {
  stack: TestStack;
  core: TestStack['core'];
  servers: TestSshServer[];
  botId: string;
  conversationId: string;
  hostId: string;
  identity: RunIdentity;
  workspace: string;
  service: SshSftpService;
  makeService(overrides?: Partial<SshSftpServiceDeps>): SshSftpService;
  audits: Array<{ action: string; detail: Record<string, unknown> }>;
  grants(): Promise<SshGrantSummary[]>;
  setPluginEnabled(value: boolean): void;
  setNetworkPolicy(value: 'none' | 'allowlist' | 'open'): void;
  bind(hostId: string, botId?: string): void;
  unbind(hostId: string, botId?: string): void;
  addHost(options?: {
    username?: string;
    trust?: boolean;
    sftp?: NonNullable<Parameters<typeof startTestSshServer>[0]>['sftp'];
  }): Promise<string>;
  serverOf(hostId: string): TestSshServer;
  pendingApproval(): Promise<Approval>;
  approvalsOfKind(): Promise<Approval[]>;
  decide(
    approval: Approval,
    approve: boolean,
    duration?: 'once' | 'conversation' | 'bot',
  ): Promise<void>;
}

const harnesses: Harness[] = [];
let fixtureCounter = 0;

async function sshFixture(): Promise<{ path: string; sha256: string }> {
  const built = await buildPluginFixture({
    dir: path.join(ROOT, `fx-${(fixtureCounter += 1)}`),
    manifest: {
      id: SSH_OPS_PLUGIN_ID,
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

async function hostIdOf(core: TestStack['core'], instanceId: string): Promise<string> {
  const { hosts } = (await core.rpc.call('ssh.hosts.list', undefined)) as {
    hosts: Array<{ id: string; instanceId: string | null }>;
  };
  const host = hosts.find((candidate) => candidate.instanceId === instanceId);
  if (host === undefined) throw new Error('host row not found for instance');
  return host.id;
}

async function trustPresentedKey(core: TestStack['core'], hostId: string): Promise<void> {
  const output = (await core.rpc.call('ssh.hosts.test', { hostId })) as SshHostTestOutput;
  const key = output.presentedKeys[0];
  if (key === undefined) throw new Error('no presented host key');
  await core.rpc.call('ssh.hosts.trustKey', {
    hostId,
    keyType: key.keyType,
    fingerprintSha256: key.fingerprintSha256,
  });
}

async function setup(): Promise<Harness> {
  const stack = await createTestStack({ sshOps: true });
  const core = stack.core;
  const services = core.services;
  const domain = services.domain!;
  await install(core, await sshFixture());

  const bot = await makeBot(core, 'SFTP Bot');
  const conversation = await openDirect(core, bot.id);
  await core.rpc.call('plugins.setBotPlugins', {
    botId: bot.id,
    pluginIds: [SSH_OPS_PLUGIN_ID],
  });

  let pluginEnabled = true;
  let networkPolicy: 'none' | 'allowlist' | 'open' = 'open';
  const audits: Harness['audits'] = [];
  const serverList: TestSshServer[] = [];
  const hostServers = new Map<string, TestSshServer>();

  const bind = (hostId: string, botId: string = bot.id): void => {
    rawMain(services)
      .prepare(
        `insert into ssh_host_bots (host_id, bot_id, created_at) values (?, ?, ?)
         on conflict(host_id, bot_id) do nothing`,
      )
      .run(hostId, botId, services.clock.now());
  };
  const unbind = (hostId: string, botId: string = bot.id): void => {
    rawMain(services)
      .prepare('delete from ssh_host_bots where host_id = ? and bot_id = ?')
      .run(hostId, botId);
  };

  const newServer = async (
    sftp: NonNullable<Parameters<typeof startTestSshServer>[0]>['sftp'] = {},
  ): Promise<TestSshServer> => {
    const server = await startTestSshServer({
      password: PASSWORD,
      allowDirectTcpip: true,
      sftp: { files: { '/pub/other.txt': 'other\n' }, ...sftp },
    });
    serverList.push(server);
    return server;
  };

  const createHost = async (
    options: {
      username?: string;
      trust?: boolean;
      sftp?: NonNullable<Parameters<typeof startTestSshServer>[0]>['sftp'];
    } = {},
  ): Promise<string> => {
    const server = await newServer(options.sftp);
    const { instance } = (await core.rpc.call('plugins.instances.create', {
      pluginId: SSH_OPS_PLUGIN_ID,
      kind: 'ssh-host',
      values: {
        label: `SFTP 主机 ${(fixtureCounter += 1)}`,
        host: '127.0.0.1',
        port: server.port,
        username: options.username ?? 'tester',
        auth_method: 'password',
        password: PASSWORD,
      },
    })) as { instance: PluginInstanceSummary };
    const hostId = await hostIdOf(core, instance.id);
    if (options.trust !== false) await trustPresentedKey(core, hostId);
    bind(hostId);
    hostServers.set(hostId, server);
    return hostId;
  };

  const baseDeps: SshSftpServiceDeps = {
    hosts: services.sshHosts!,
    grants: services.sshHostGrants!,
    approvals: domain.approvals,
    broker: services.sshBroker!,
    secrets: domain.secrets,
    audit: {
      recordSystem: async (action, detail) => {
        audits.push({ action, detail });
      },
    },
    clock: services.clock,
    logger: services.logger,
    bots: domain.bots,
    sshPluginActive: async () => pluginEnabled,
    networkPolicyOf: async () => networkPolicy,
    taint: services.taint ?? undefined,
    workspacePath: (identity) =>
      identity.botId !== null && identity.conversationId !== null
        ? workspacePathFor(services.paths, identity.botId, identity.conversationId)
        : null,
  };
  const makeService = (overrides: Partial<SshSftpServiceDeps> = {}): SshSftpService =>
    new SshSftpService({ ...baseDeps, ...overrides });
  const service = makeService();

  const hostId = await createHost();
  const identity: RunIdentity = {
    runId: 'run_sftp',
    botId: bot.id,
    conversationId: conversation.id,
    loopType: 'task',
  };
  const workspace = workspacePathFor(services.paths, bot.id, conversation.id);

  const approvalsOfKind = async (): Promise<Approval[]> =>
    (await domain.approvals.list(conversation.id)).filter((a) => a.kind === 'ssh_sftp');

  const harness: Harness = {
    stack,
    core,
    servers: serverList,
    botId: bot.id,
    conversationId: conversation.id,
    hostId,
    identity,
    workspace,
    service,
    makeService,
    audits,
    grants: () => services.sshHostGrants!.list({ botId: bot.id }),
    setPluginEnabled: (value) => {
      pluginEnabled = value;
    },
    setNetworkPolicy: (value) => {
      networkPolicy = value;
    },
    bind,
    unbind,
    addHost: createHost,
    serverOf: (hostId) => {
      const server = hostServers.get(hostId);
      if (server === undefined) throw new Error(`no test server for host ${hostId}`);
      return server;
    },
    pendingApproval: async () =>
      waitForPending(() =>
        approvalsOfKind().then((rows) => rows.find((a) => a.status === 'pending') ?? null),
      ),
    approvalsOfKind,
    decide: async (approval, approve, duration) => {
      await core.rpc.call('approvals.decide', {
        id: approval.id,
        approve,
        ...(duration !== undefined ? { duration } : {}),
      });
    },
  };
  harnesses.push(harness);
  return harness;
}

async function waitForPending<T>(read: () => Promise<T | null>): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for a pending approval');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function listSftp(harness: Harness, input: { path: string; hostId?: string }) {
  return harness.service.list(harness.identity, {
    hostId: input.hostId ?? harness.hostId,
    path: input.path,
  });
}

function readSftp(
  harness: Harness,
  input: { remotePath: string; hostId?: string; reason?: string },
) {
  return harness.service.read(harness.identity, {
    hostId: input.hostId ?? harness.hostId,
    remotePath: input.remotePath,
    reason: input.reason ?? '测试下载',
  });
}

function writeSftp(
  harness: Harness,
  input: {
    localPath: string;
    remotePath: string;
    hostId?: string;
    overwrite?: boolean;
    reason?: string;
  },
) {
  return harness.service.write(harness.identity, {
    hostId: input.hostId ?? harness.hostId,
    localPath: input.localPath,
    remotePath: input.remotePath,
    ...(input.overwrite !== undefined ? { overwrite: input.overwrite } : {}),
    reason: input.reason ?? '测试上传',
  });
}

function transferFiles(harness: Harness): string[] {
  const dir = path.join(harness.workspace, SSH_SFTP_TRANSFER_DIR);
  try {
    statSync(dir);
  } catch {
    return [];
  }
  return readdirSync(dir, { recursive: true })
    .map((entry) => path.join(dir, String(entry)))
    .filter((entry) => statSync(entry).isFile());
}

describe('ssh_sftp_list', () => {
  it('lists one directory without approval and audits only path / entry count', async () => {
    const harness = await setup();
    const result = await listSftp(harness, { path: '/pub' });
    expect(result.path).toBe('/pub');
    expect(result.entries.map((entry) => entry.name)).toEqual([
      'hello.txt',
      'large.bin',
      'other.txt',
      'sub',
    ]);
    const byName = new Map(result.entries.map((entry) => [entry.name, entry]));
    expect(byName.get('hello.txt')).toMatchObject({
      type: 'file',
      size: 'hello from sftp\n'.length,
    });
    expect(byName.get('large.bin')).toMatchObject({
      type: 'file',
      size: 32 * 1024 * 1024 + 1,
    });
    expect(byName.get('sub')).toMatchObject({ type: 'dir' });

    expect(await harness.approvalsOfKind()).toEqual([]);
    expect(await harness.grants()).toEqual([]);
    const audit = harness.audits.filter((entry) => entry.action === 'ssh_sftp_list').at(-1)!;
    expect(audit.detail).toMatchObject({
      botId: harness.botId,
      hostId: harness.hostId,
      path: '/pub',
      entryCount: 4,
      chainHostIds: [],
    });
    // No file names / contents in the audit detail.
    expect(JSON.stringify(audit.detail)).not.toContain('hello.txt');
    expect(JSON.stringify(audit.detail)).not.toContain('hello from sftp');
  });

  it('is available in a conversation turn (read-only) and rejects a file path', async () => {
    const harness = await setup();
    const turnIdentity: RunIdentity = { ...harness.identity, loopType: 'turn' };
    const result = await harness.service.list(turnIdentity, {
      hostId: harness.hostId,
      path: '/pub',
    });
    expect(result.entries.length).toBe(4);
    await expect(listSftp(harness, { path: '/pub/hello.txt' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });
});

describe('ssh_sftp_read', () => {
  it('cards once, downloads into .ssh-transfers with 0600, and audits without content', async () => {
    const harness = await setup();
    const running = readSftp(harness, { remotePath: '/pub/hello.txt' });
    const approval = await harness.pendingApproval();
    expect(approval.kind).toBe('ssh_sftp');
    expect(approval.autoApproved).toBe(false);
    expect(approval.payload).toMatchObject({
      hostId: harness.hostId,
      username: 'tester',
      operation: 'read',
      remotePath: '/pub/hello.txt',
      reason: '测试下载',
      chain: [],
      durations: ['once', 'conversation', 'bot'],
    });
    const expectedLocal = path.join(
      harness.workspace,
      SSH_SFTP_TRANSFER_DIR,
      'run_sftp',
      'hello.txt',
    );
    expect(approval.payload['localPath']).toBe(expectedLocal);
    expect(approval.payload['sizeBytes']).toBe('hello from sftp\n'.length);
    expect(JSON.stringify(approval.payload)).not.toMatch(/password|PRIVATE KEY/);

    await harness.decide(approval, true, 'once');
    const result = await running;
    // The returned path is canonical (symlinks resolved); the payload showed the
    // workspace-relative location before the directory existed.
    expect(result.localPath).toBe(realpathSync(expectedLocal));
    expect(result.sizeBytes).toBe('hello from sftp\n'.length);
    expect(result.truncated).toBe(false);
    expect(result.approvedBy).toBe('user');
    expect(result.approvalId).toBe(approval.id);
    expect(readFileSync(expectedLocal, 'utf8')).toBe('hello from sftp\n');
    // Windows ACL model ignores POSIX mode bits from createWriteStream/chmod;
    // the product still requests 0600/0700, but the assertion is Unix-only.
    if (process.platform !== 'win32') {
      expect(statSync(expectedLocal).mode & 0o777).toBe(0o600);
      expect(statSync(path.dirname(expectedLocal)).mode & 0o777).toBe(0o700);
    }

    const audit = harness.audits.filter((entry) => entry.action === 'ssh_sftp_read').at(-1)!;
    expect(audit.detail).toMatchObject({
      botId: harness.botId,
      hostId: harness.hostId,
      conversationId: harness.conversationId,
      runId: 'run_sftp',
      remotePath: '/pub/hello.txt',
      localPath: result.localPath,
      sizeBytes: result.sizeBytes,
      approvedBy: 'user',
      approvalId: approval.id,
      tainted: false,
    });
    const serialized = JSON.stringify(audit.detail);
    expect(serialized).not.toContain('hello from sftp');
    expect(serialized).not.toContain(PASSWORD);
  });

  it('a conversation grant skips the card for the exact path only; a different path cards again', async () => {
    const harness = await setup();
    const first = readSftp(harness, { remotePath: '/pub/hello.txt' });
    const approval = await harness.pendingApproval();
    await harness.decide(approval, true, 'conversation');
    await first;

    const grants = await harness.grants();
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      botId: harness.botId,
      hostId: harness.hostId,
      conversationId: harness.conversationId,
      verb: 'sftp_read',
    });
    expect(grants[0]!.actionPreview).toContain('/pub/hello.txt');

    const second = await Promise.race([
      readSftp(harness, { remotePath: '/pub/hello.txt' }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('a card appeared for a granted path')), 2_000),
      ),
    ]);
    expect(second.approvedBy).toBe('grant');
    expect(second.grantId).toBe(grants[0]!.id);
    // Second download never overwrites: it gets a numeric suffix.
    expect(second.localPath).toContain('hello-1.txt');
    expect(await harness.approvalsOfKind()).toHaveLength(1);
    expect(
      harness.audits.filter((entry) => entry.action === 'ssh_sftp_read').at(-1)?.detail,
    ).toMatchObject({ approvedBy: 'grant', grantId: grants[0]!.id });

    // Another path is a different action hash: its own card.
    const third = readSftp(harness, { remotePath: '/pub/other.txt' });
    const other = await harness.pendingApproval();
    expect(other.payload['remotePath']).toBe('/pub/other.txt');
    await harness.decide(other, true, 'once');
    expect((await third).approvedBy).toBe('user');
    expect(await harness.grants()).toHaveLength(1);
  });

  it('root hosts never receive a grant even when the user picks a wider duration', async () => {
    const harness = await setup();
    const rootHostId = await harness.addHost({ username: 'root' });
    const running = readSftp(harness, { remotePath: '/pub/hello.txt', hostId: rootHostId });
    const approval = await harness.pendingApproval();
    expect(approval.payload['durations']).toEqual(['once']);
    await harness.decide(approval, true, 'conversation');
    const result = await running;
    expect(result.grantId).toBeUndefined();
    expect(await harness.grants()).toEqual([]);
  });

  it('taint ignores an existing grant and forces a once-only card', async () => {
    const harness = await setup();
    const first = readSftp(harness, { remotePath: '/pub/hello.txt' });
    const approval = await harness.pendingApproval();
    await harness.decide(approval, true, 'conversation');
    await first;
    expect(await harness.grants()).toHaveLength(1);

    await harness.core.services.taint!.mark(harness.botId, harness.conversationId);
    const second = readSftp(harness, { remotePath: '/pub/hello.txt' });
    const taintedApproval = await harness.pendingApproval();
    expect(taintedApproval.payload['tainted']).toBe(true);
    expect(taintedApproval.payload['durations']).toEqual(['once']);
    await harness.decide(taintedApproval, true, 'once');
    const result = await second;
    expect(result.approvedBy).toBe('user');
    expect(result.tainted).toBe(true);
  });

  it('rejects a file above the size cap before a card and leaves no partial file', async () => {
    const harness = await setup();
    await expect(readSftp(harness, { remotePath: '/pub/large.bin' })).rejects.toMatchObject({
      code: 'SSH_OUTPUT_LIMIT',
    });
    expect(await harness.approvalsOfKind()).toEqual([]);
    expect(transferFiles(harness)).toEqual([]);
  });

  it('refuses secrets in the reason / path before creating a card', async () => {
    const harness = await setup();
    await harness.core.services.domain!.secrets.setValue('test:sftp-secret', KNOWN_SECRET);
    await expect(
      readSftp(harness, { remotePath: '/pub/hello.txt', reason: `下载 ${KNOWN_SECRET}` }),
    ).rejects.toMatchObject({ code: 'SSH_SECRET_IN_COMMAND' });
    await expect(
      readSftp(harness, { remotePath: `/pub/${KNOWN_SECRET}.txt` }),
    ).rejects.toMatchObject({ code: 'SSH_SECRET_IN_COMMAND' });
    expect(await harness.approvalsOfKind()).toEqual([]);
  });
});

describe('ssh_sftp_write', () => {
  it('uploads an approved workspace file and audits size / paths without content', async () => {
    const harness = await setup();
    mkdirSync(harness.workspace, { recursive: true });
    const localPath = path.join(harness.workspace, 'report.txt');
    writeFileSync(localPath, 'uploaded payload\n');
    const resolvedLocal = realpathSync(localPath);

    const running = writeSftp(harness, {
      localPath: 'report.txt',
      remotePath: '/pub/report.txt',
    });
    const approval = await harness.pendingApproval();
    expect(approval.payload).toMatchObject({
      operation: 'write',
      remotePath: '/pub/report.txt',
      localPath: resolvedLocal,
      sizeBytes: 'uploaded payload\n'.length,
      durations: ['once', 'conversation', 'bot'],
    });
    await harness.decide(approval, true, 'conversation');
    const result = await running;
    expect(result).toMatchObject({
      remotePath: '/pub/report.txt',
      sizeBytes: 'uploaded payload\n'.length,
      overwritten: false,
      approvedBy: 'user',
    });
    expect(harness.servers[0]!.sftpFiles.get('/pub/report.txt')?.data.toString()).toBe(
      'uploaded payload\n',
    );
    // The local file is untouched.
    expect(readFileSync(localPath, 'utf8')).toBe('uploaded payload\n');

    const audit = harness.audits.filter((entry) => entry.action === 'ssh_sftp_write').at(-1)!;
    expect(audit.detail).toMatchObject({
      remotePath: '/pub/report.txt',
      localPath: resolvedLocal,
      sizeBytes: result.sizeBytes,
      overwrite: false,
      approvedBy: 'user',
    });
    const serialized = JSON.stringify(audit.detail);
    expect(serialized).not.toContain('uploaded payload');
    expect(serialized).not.toContain(PASSWORD);
    expect((await harness.grants())[0]).toMatchObject({
      verb: 'sftp_write',
      conversationId: harness.conversationId,
    });
  });

  it('overwrite=false refuses an existing remote file; overwrite=true replaces it', async () => {
    const harness = await setup();
    mkdirSync(harness.workspace, { recursive: true });
    writeFileSync(path.join(harness.workspace, 'replace.txt'), 'new contents\n');

    await expect(
      writeSftp(harness, { localPath: 'replace.txt', remotePath: '/pub/hello.txt' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(await harness.approvalsOfKind()).toEqual([]);

    const running = writeSftp(harness, {
      localPath: 'replace.txt',
      remotePath: '/pub/hello.txt',
      overwrite: true,
    });
    const approval = await harness.pendingApproval();
    await harness.decide(approval, true, 'once');
    const result = await running;
    expect(result.overwritten).toBe(true);
    expect(harness.servers[0]!.sftpFiles.get('/pub/hello.txt')?.data.toString()).toBe(
      'new contents\n',
    );
  });

  it('refuses files outside the workspace and symlink escapes', async () => {
    const harness = await setup();
    const outside = path.join(ROOT, 'outside-secret.txt');
    writeFileSync(outside, 'outside\n');

    await expect(
      writeSftp(harness, { localPath: outside, remotePath: '/pub/outside.txt' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    mkdirSync(harness.workspace, { recursive: true });
    const link = path.join(harness.workspace, 'escape.txt');
    symlinkSync(outside, link);
    await expect(
      writeSftp(harness, { localPath: 'escape.txt', remotePath: '/pub/escape.txt' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(await harness.approvalsOfKind()).toEqual([]);
    expect(harness.servers[0]!.sftpOps.filter((op) => op.startsWith('WRITE'))).toEqual([]);
  });

  it('refuses a workspace file above the upload size cap before a card', async () => {
    const harness = await setup();
    mkdirSync(harness.workspace, { recursive: true });
    const big = path.join(harness.workspace, 'big.bin');
    writeFileSync(big, '');
    truncateSync(big, SSH_SFTP_MAX_FILE_BYTES + 1);

    await expect(
      writeSftp(harness, { localPath: 'big.bin', remotePath: '/pub/big.bin' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(await harness.approvalsOfKind()).toEqual([]);
  });

  it('the grant hash binds the overwrite flag', () => {
    expect(sshSftpGrantHash('sftp_write', '/pub/x.txt', false)).toBe(
      sshSftpGrantHash('sftp_write', '/pub//x.txt/', false),
    );
    expect(sshSftpGrantHash('sftp_write', '/pub/x.txt', false)).not.toBe(
      sshSftpGrantHash('sftp_write', '/pub/x.txt', true),
    );
    expect(sshSftpGrantHash('sftp_read', '/pub/x.txt')).not.toBe(
      sshSftpGrantHash('sftp_read', '/pub/y.txt'),
    );
  });
});

describe('ssh_sftp_write: remote cleanup safety', () => {
  it('a remote file that appears while the card waits is never deleted (wx EEXIST)', async () => {
    const harness = await setup();
    mkdirSync(harness.workspace, { recursive: true });
    writeFileSync(path.join(harness.workspace, 'race.txt'), 'local\n');
    const server = harness.serverOf(harness.hostId);

    const running = writeSftp(harness, {
      localPath: 'race.txt',
      remotePath: '/pub/race.txt',
    });
    const approval = await harness.pendingApproval();
    // The remote path appears after the pre-check, before the exclusive create.
    server.sftpFiles.set('/pub/race.txt', { data: Buffer.from('remote winner\n'), size: 14 });
    await harness.decide(approval, true, 'once');

    await expect(running).rejects.toMatchObject({ code: 'SSH_CONNECT_FAILED' });
    expect(server.sftpFiles.get('/pub/race.txt')?.data.toString()).toBe('remote winner\n');
    // The failed exclusive create never had the right to remove the file.
    expect(server.sftpOps).not.toContain('REMOVE /pub/race.txt');
  });

  it('a failed overwrite rename keeps the original file and removes only the temp file', async () => {
    const harness = await setup();
    const hostId = await harness.addHost({ username: 'deploy', sftp: { rejectRename: true } });
    const server = harness.serverOf(hostId);
    const original = server.sftpFiles.get('/pub/hello.txt')!.data.toString();
    mkdirSync(harness.workspace, { recursive: true });
    writeFileSync(path.join(harness.workspace, 'replace.txt'), 'replacement\n');

    const running = writeSftp(harness, {
      hostId,
      localPath: 'replace.txt',
      remotePath: '/pub/hello.txt',
      overwrite: true,
    });
    const approval = await harness.pendingApproval();
    expect(approval.payload['overwrite']).toBe(true);
    await harness.decide(approval, true, 'once');
    await expect(running).rejects.toBeInstanceOf(Error);

    // Original target untouched; the temp sibling is gone.
    expect(server.sftpFiles.get('/pub/hello.txt')?.data.toString()).toBe(original);
    expect([...server.sftpFiles.keys()].some((file) => file.includes('.kepcup-tmp-'))).toBe(false);
    expect(server.sftpOps.some((op) => op.startsWith('RENAME /pub/hello.txt.kepcup-tmp-'))).toBe(
      true,
    );
  });

  it('audits a post-approval local source validation failure', async () => {
    const harness = await setup();
    mkdirSync(harness.workspace, { recursive: true });
    const localPath = path.join(harness.workspace, 'vanishing.txt');
    writeFileSync(localPath, 'gone soon\n');

    const running = writeSftp(harness, {
      localPath: 'vanishing.txt',
      remotePath: '/pub/vanishing.txt',
    });
    const approval = await harness.pendingApproval();
    unlinkSync(localPath);
    await harness.decide(approval, true, 'once');
    await expect(running).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    const failure = harness.audits.filter((entry) => entry.action === 'ssh_sftp_write').at(-1);
    expect(failure?.detail).toMatchObject({
      hostId: harness.hostId,
      approvedBy: 'user',
      approvalId: approval.id,
      tainted: false,
      errorCode: 'INVALID_INPUT',
    });
    expect(failure?.detail['remotePath']).toBe('/pub/vanishing.txt');
  });
});

describe('ssh_sftp timeouts and cancellation', () => {
  it('a hung SFTP subsystem times out, drops the bad session and leaves exec usable', async () => {
    const harness = await setup();
    const hostId = await harness.addHost({ username: 'deploy', sftp: { hangOpenOnce: true } });
    // Short budget only for the hung open. A healthy list on CI can exceed a few
    // hundred ms, so recovery assertions use the default service timeout.
    const hung = harness.makeService({ timeoutMs: 200 });

    await expect(hung.list(harness.identity, { hostId, path: '/pub' })).rejects.toMatchObject({
      code: 'SSH_TIMEOUT',
    });

    // The queue / session is not wedged: a later exec reconnects and runs.
    const exec = await harness.core.services.sshBroker!.exec(
      harness.botId,
      hostId,
      'echo after-timeout',
    );
    expect(exec.stdout).toBe('after-timeout\n');

    // A new SFTP channel is accepted and works normally.
    const listed = await harness.service.list(harness.identity, { hostId, path: '/pub' });
    expect(listed.entries.map((entry) => entry.name)).toContain('hello.txt');
  });

  it('a hung metadata op times out, releases the lease and keeps exec on the same session', async () => {
    const harness = await setup();
    const hostId = await harness.addHost({ username: 'deploy', sftp: { hangStatOnce: true } });
    // Must clear channel-open on slow CI before the hung STAT is observed; the
    // hang itself never answers, so 2s still fails closed quickly.
    const hung = harness.makeService({ timeoutMs: 2_000 });

    await expect(hung.list(harness.identity, { hostId, path: '/pub' })).rejects.toMatchObject({
      code: 'SSH_TIMEOUT',
    });

    // The session itself is still healthy: exec runs without reconnecting.
    const exec = await harness.core.services.sshBroker!.exec(
      harness.botId,
      hostId,
      'echo still-alive',
    );
    expect(exec.stdout).toBe('still-alive\n');
    // A second channel answers normally.
    const listed = await harness.service.list(harness.identity, { hostId, path: '/pub' });
    expect(listed.entries.length).toBeGreaterThan(0);
  });

  it('a server refusing the SFTP subsystem keeps the SSH session reusable for exec', async () => {
    const harness = await setup();
    const hostId = await harness.addHost({
      username: 'deploy',
      sftp: { rejectSftpOnce: true },
    });
    const server = harness.serverOf(hostId);
    const baseline = server.connections;

    // First SFTP request is refused by the server; the stable code + safe copy.
    await expect(
      harness.service.list(harness.identity, { hostId, path: '/pub' }),
    ).rejects.toMatchObject({ code: 'SSH_CONNECT_FAILED' });
    expect(server.connections).toBe(baseline + 1);

    // The SSH connection was kept: exec reuses it (no new TCP connection).
    const exec = await harness.core.services.sshBroker!.exec(
      harness.botId,
      hostId,
      'echo after-sftp-reject',
    );
    expect(exec.stdout).toBe('after-sftp-reject\n');
    expect(server.connections).toBe(baseline + 1);

    // And a later SFTP request on the same session works.
    const listed = await harness.service.list(harness.identity, { hostId, path: '/pub' });
    expect(listed.entries.some((entry) => entry.name === 'hello.txt')).toBe(true);
    expect(server.connections).toBe(baseline + 1);
  });

  it('an aborted metadata request rejects SSH_TIMEOUT and does not keep the queue', async () => {
    const harness = await setup();
    const hostId = await harness.addHost({ username: 'deploy', sftp: { hangStatOnce: true } });
    const service = harness.makeService({ timeoutMs: 5_000 });
    const controller = new AbortController();

    const running = service.list(
      harness.identity,
      { hostId, path: '/pub' },
      { signal: controller.signal },
    );
    controller.abort();
    await expect(running).rejects.toMatchObject({ code: 'SSH_TIMEOUT' });

    const exec = await harness.core.services.sshBroker!.exec(
      harness.botId,
      hostId,
      'echo after-abort',
    );
    expect(exec.stdout).toBe('after-abort\n');
  });
});

describe('ssh_sftp_list: redaction and cap', () => {
  it('redacts known secrets in remote entry names', async () => {
    const harness = await setup();
    await harness.core.services.domain!.secrets.setValue('test:sftp-name-secret', KNOWN_SECRET);
    const hostId = await harness.addHost({
      username: 'deploy',
      sftp: { files: { [`/pub/${KNOWN_SECRET}.txt`]: 'x' } },
    });

    const listed = await listSftp(harness, { hostId, path: '/pub' });
    const names = listed.entries.map((entry) => entry.name);
    expect(names.some((name) => name.includes('[REDACTED]'))).toBe(true);
    expect(names.join('\n')).not.toContain(KNOWN_SECRET);
  });

  it('caps the entry count and records truncated in the result and audit', async () => {
    const harness = await setup();
    const service = harness.makeService({ listMaxEntries: 2 });
    const listed = await service.list(harness.identity, { hostId: harness.hostId, path: '/pub' });
    expect(listed.entries).toHaveLength(2);
    expect(listed.truncated).toBe(true);
    const audit = harness.audits.filter((entry) => entry.action === 'ssh_sftp_list').at(-1)!;
    expect(audit.detail).toMatchObject({ entryCount: 2, truncated: true });
  });
});

describe('ssh_sftp: jump chain and per-path grants', () => {
  it('runs SFTP through a jump host and captures the chain in the approval payload', async () => {
    const harness = await setup();
    const jumpHostId = await harness.addHost({ username: 'jumper' });
    const targetHostId = await harness.addHost({ username: 'deploy' });
    await harness.core.services.sshHosts!.setJumps(targetHostId, [jumpHostId]);

    const listed = await listSftp(harness, { hostId: targetHostId, path: '/pub' });
    expect(listed.entries.some((entry) => entry.name === 'hello.txt')).toBe(true);
    expect(harness.serverOf(jumpHostId).tcpipLog.length).toBeGreaterThan(0);
    expect(harness.serverOf(targetHostId).sftpOps.some((op) => op.startsWith('OPENDIR /pub'))).toBe(
      true,
    );

    // The approval payload of a read through the chain shows the jump.
    const running = readSftp(harness, { hostId: targetHostId, remotePath: '/pub/hello.txt' });
    const approval = await harness.pendingApproval();
    expect(approval.payload['chain']).toEqual([
      expect.objectContaining({ hostId: jumpHostId, username: 'jumper' }),
    ]);
    await harness.decide(approval, true, 'once');
    await expect(running).resolves.toMatchObject({ sizeBytes: 'hello from sftp\n'.length });
  });

  it('create-only and overwrite grants for the same path are separate authorizations', async () => {
    const harness = await setup();
    const server = harness.serverOf(harness.hostId);
    mkdirSync(harness.workspace, { recursive: true });
    writeFileSync(path.join(harness.workspace, 'grant.txt'), 'grant body\n');
    const remotePath = '/pub/grant.txt';

    const first = writeSftp(harness, { localPath: 'grant.txt', remotePath });
    const firstCard = await harness.pendingApproval();
    expect(firstCard.payload['overwrite']).toBe(false);
    await harness.decide(firstCard, true, 'conversation');
    await first;

    // Remove the created file so the create-only grant is usable again.
    server.sftpFiles.delete(remotePath);
    const grantedCreate = await Promise.race([
      writeSftp(harness, { localPath: 'grant.txt', remotePath }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('create grant did not cover the same path')), 2_000),
      ),
    ]);
    expect(grantedCreate.approvedBy).toBe('grant');

    // Overwrite of the same path is a different action hash: new card.
    const overwrite = writeSftp(harness, {
      localPath: 'grant.txt',
      remotePath,
      overwrite: true,
    });
    const overwriteCard = await harness.pendingApproval();
    expect(overwriteCard.payload['overwrite']).toBe(true);
    await harness.decide(overwriteCard, true, 'conversation');
    await overwrite;

    const grantedOverwrite = await Promise.race([
      writeSftp(harness, { localPath: 'grant.txt', remotePath, overwrite: true }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('overwrite grant did not cover the same path')), 2_000),
      ),
    ]);
    expect(grantedOverwrite.approvedBy).toBe('grant');

    const writeGrants = (await harness.grants()).filter((grant) => grant.verb === 'sftp_write');
    expect(writeGrants).toHaveLength(2);
    expect(writeGrants.map((grant) => grant.actionPreview).sort()).toEqual([
      `上传 ${remotePath}`,
      `覆盖上传 ${remotePath}`,
    ]);
    expect(await harness.approvalsOfKind()).toHaveLength(2);
  });
});

describe('ssh_sftp authorization lifecycle', () => {
  it('a host identity change while the card waits refuses to transfer (SSH_GRANT_INVALID)', async () => {
    const harness = await setup();
    const running = readSftp(harness, { remotePath: '/pub/hello.txt' });
    const refusal = expect(running).rejects.toMatchObject({ code: 'SSH_GRANT_INVALID' });
    const approval = await harness.pendingApproval();
    rawMain(harness.core.services)
      .prepare('update ssh_hosts set port = port + 1, updated_at = updated_at + 1 where id = ?')
      .run(harness.hostId);
    await harness.decide(approval, true, 'once');
    await refusal;
    expect(transferFiles(harness)).toEqual([]);
  });

  it('an unbind while the card waits refuses to transfer', async () => {
    const harness = await setup();
    const running = readSftp(harness, { remotePath: '/pub/hello.txt' });
    const refusal = expect(running).rejects.toMatchObject({ code: 'SSH_GRANT_INVALID' });
    const approval = await harness.pendingApproval();
    harness.unbind(harness.hostId);
    await harness.decide(approval, true, 'once');
    await refusal;
    expect(transferFiles(harness)).toEqual([]);
  });

  it('a taint that appears while the card waits refuses to transfer', async () => {
    const harness = await setup();
    const running = readSftp(harness, { remotePath: '/pub/hello.txt' });
    const refusal = expect(running).rejects.toMatchObject({ code: 'SSH_GRANT_INVALID' });
    const approval = await harness.pendingApproval();
    await harness.core.services.taint!.mark(harness.botId, harness.conversationId);
    await harness.decide(approval, true, 'once');
    await refusal;
    expect(transferFiles(harness)).toEqual([]);
  });

  it('unbound host / disabled plugin / unverified host / network none are refused', async () => {
    const harness = await setup();

    harness.setPluginEnabled(false);
    await expect(listSftp(harness, { path: '/pub' })).rejects.toMatchObject({
      code: 'SSH_HOST_FORBIDDEN',
    });
    await expect(readSftp(harness, { remotePath: '/pub/hello.txt' })).rejects.toMatchObject({
      code: 'SSH_HOST_FORBIDDEN',
    });
    harness.setPluginEnabled(true);

    harness.unbind(harness.hostId);
    await expect(listSftp(harness, { path: '/pub' })).rejects.toMatchObject({
      code: 'SSH_HOST_FORBIDDEN',
    });
    harness.bind(harness.hostId);

    const unverified = await harness.addHost({ username: 'deploy', trust: false });
    await expect(listSftp(harness, { path: '/pub', hostId: unverified })).rejects.toMatchObject({
      code: 'SSH_HOST_UNVERIFIED',
    });

    harness.setNetworkPolicy('none');
    await expect(readSftp(harness, { remotePath: '/pub/hello.txt' })).rejects.toMatchObject({
      code: 'SSH_NETWORK_DISABLED',
    });

    expect(await harness.approvalsOfKind()).toEqual([]);
  });

  it('read / write stay task-only (RUN_READ_ONLY in a turn)', async () => {
    const harness = await setup();
    const turnIdentity: RunIdentity = { ...harness.identity, loopType: 'turn' };
    await expect(
      harness.service.read(turnIdentity, {
        hostId: harness.hostId,
        remotePath: '/pub/hello.txt',
        reason: '对话轮下载',
      }),
    ).rejects.toMatchObject({ code: 'RUN_READ_ONLY' });
    await expect(
      harness.service.write(turnIdentity, {
        hostId: harness.hostId,
        localPath: 'x.txt',
        remotePath: '/pub/x.txt',
        reason: '对话轮上传',
      }),
    ).rejects.toMatchObject({ code: 'RUN_READ_ONLY' });
  });
});

describe('orchestrator wiring (D152 Phase 5B)', () => {
  it('a read-only task mounts ssh_sftp_list but never read / write', async () => {
    const harness = await setup();
    const { core, llm } = harness.stack;
    llm.script(
      'mock-main',
      viaTask({
        writes: false,
        taskSteps: [
          step().replyToolCall('ssh_sftp_list', { host_id: harness.hostId, path: '/pub' }),
          step().replyText('目录看过了'),
        ],
        relay: 'RELAY-SFTP-LIST',
      }),
    );
    await sendBatch(core, harness.conversationId, ['看看远端目录']);
    const task = await waitForRun(core, harness.conversationId, 'completed', {
      loopType: 'task',
      timeoutMs: 60_000,
    });

    const { steps } = (await core.rpc.call('runs.steps', { runId: task.id })) as {
      steps: Array<{ type: string; payload: Record<string, unknown> }>;
    };
    const toolResult = steps.find(
      (entry) => entry.type === 'tool_result' && entry.payload['toolName'] === 'ssh_sftp_list',
    );
    expect(toolResult).toBeDefined();
    expect(String(toolResult!.payload['content'])).toContain('<untrusted>');
    expect(String(toolResult!.payload['content'])).toContain('hello.txt');
    expect(await harness.approvalsOfKind()).toEqual([]);

    const taskRequests = llm
      .requestsFor('mock-main')
      .filter((request) => JSON.stringify(request.body.messages ?? []).includes('<task_brief'));
    expect(taskRequests.length).toBeGreaterThan(0);
    const toolNames = (taskRequests[0]!.body.tools ?? []).map((tool) => {
      const entry = tool as { function?: { name?: string }; name?: string };
      return entry.function?.name ?? entry.name ?? '';
    });
    expect(toolNames).toContain('ssh_sftp_list');
    expect(toolNames).not.toContain('ssh_sftp_read');
    expect(toolNames).not.toContain('ssh_sftp_write');
  });
});

describe('ssh_sftp: bypass (完全控制) auto-approval', () => {
  async function setBypass(harness: Harness): Promise<void> {
    await harness.core.services.domain!.permissionMode.set({
      conversationId: harness.conversationId,
      mode: 'bypass',
      acknowledgeRisk: true,
    });
  }

  it('read and write run without a card, report approvedBy bypass, and leave no grant', async () => {
    const harness = await setup();
    await setBypass(harness);
    mkdirSync(harness.workspace, { recursive: true });
    writeFileSync(path.join(harness.workspace, 'bypass-upload.txt'), 'bypass payload\n');

    const readResult = await Promise.race([
      readSftp(harness, { remotePath: '/pub/hello.txt' }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('a card appeared: bypass sftp read')), 2_000),
      ),
    ]);
    expect(readResult.approvedBy).toBe('bypass');
    expect(readResult.sizeBytes).toBe('hello from sftp\n'.length);
    const readAudit = harness.audits.filter((entry) => entry.action === 'ssh_sftp_read').at(-1)!;
    expect(readAudit.detail).toMatchObject({ approvedBy: 'bypass' });

    const writeResult = await Promise.race([
      writeSftp(harness, {
        localPath: 'bypass-upload.txt',
        remotePath: '/pub/bypass-upload.txt',
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('a card appeared: bypass sftp write')), 2_000),
      ),
    ]);
    expect(writeResult.approvedBy).toBe('bypass');
    expect(writeResult.overwritten).toBe(false);
    expect(harness.servers[0]!.sftpFiles.get('/pub/bypass-upload.txt')?.data.toString()).toBe(
      'bypass payload\n',
    );
    const writeAudit = harness.audits.filter((entry) => entry.action === 'ssh_sftp_write').at(-1)!;
    expect(writeAudit.detail).toMatchObject({ approvedBy: 'bypass' });

    const approvals = await harness.approvalsOfKind();
    expect(approvals).toHaveLength(2);
    for (const approval of approvals) {
      expect(approval.autoApproved).toBe(true);
      expect(approval.status).toBe('approved');
      expect(approval.decision).toMatchObject({ via: 'bypass' });
      expect(approval.decision?.duration).toBeUndefined();
    }
    expect(await harness.grants()).toEqual([]);
  });

  it('still refuses an auto-approval without a recognised source marker (fail closed)', async () => {
    const harness = await setup();
    const service = harness.makeService({
      approvals: {
        request: async () => ({
          decision: 'approved' as const,
          approval: {
            id: 'apr_sftp_fake',
            kind: 'ssh_sftp',
            botId: harness.botId,
            conversationId: harness.conversationId,
            runId: harness.identity.runId,
            payload: {},
            status: 'approved',
            decision: null,
            autoApproved: true,
            messageId: null,
            createdAt: 0,
            decidedAt: 0,
          },
        }),
      } as unknown as SshSftpServiceDeps['approvals'],
    });
    await expect(
      service.read(harness.identity, {
        hostId: harness.hostId,
        remotePath: '/pub/hello.txt',
        reason: '不应执行的自动批准',
      }),
    ).rejects.toMatchObject({ code: 'SSH_GRANT_INVALID' });
  });

  it('a tainted conversation auto-approves the transfer in bypass mode (blacklist mode, no card)', async () => {
    const harness = await setup();
    await setBypass(harness);
    await harness.core.services.taint!.mark(harness.botId, harness.conversationId);
    const result = await readSftp(harness, { remotePath: '/pub/hello.txt' });
    expect(result.approvedBy).toBe('bypass');
    const rows = await harness.approvalsOfKind();
    expect(rows.filter((a) => a.status === 'pending')).toEqual([]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'approved',
      autoApproved: true,
      decision: { via: 'bypass' },
    });
  });
});

describe('ssh_sftp helpers', () => {
  it('sanitizes download basenames so a remote path cannot escape the transfer dir', () => {
    expect(safeDownloadBaseName('/pub/hello.txt')).toBe('hello.txt');
    expect(safeDownloadBaseName('/pub/..')).toBe('download');
    expect(safeDownloadBaseName('/pub/')).toBe('pub');
    expect(safeDownloadBaseName('/pub/a/b')).toBe('b');
    const backslashed = safeDownloadBaseName('/pub/..\\..\\evil');
    expect(backslashed).not.toMatch(/[/\\]/);
    expect(backslashed).toBe('.._.._evil');
    expect(safeDownloadBaseName('/pub/nul.txt')).toBe('_nul.txt');
    expect(safeDownloadBaseName(`/pub/${'x'.repeat(400)}.txt`).length).toBeLessThanOrEqual(200);
  });

  it('start.ts assembles the SFTP service', async () => {
    const harness = await setup();
    expect(harness.core.services.sshSftp).not.toBeNull();
    expect(SSH_SFTP_MAX_FILE_BYTES).toBe(32 * 1024 * 1024);
  });
});
