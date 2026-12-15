import { describe, expect, it } from 'vitest';
import {
  APP_RPC_METHODS,
  SSH_HOST_STATUS_VALUES,
  SSH_MAX_JUMP_DEPTH,
  SSH_SFTP_MAX_FILE_BYTES,
  SSH_SFTP_TRANSFER_DIR,
  approvalKindSchema,
  rpcEventSchemas,
  rpcMethodSchemas,
  sshExecApprovalPayloadSchema,
  sshSftpApprovalPayloadSchema,
  sshGrantSummarySchema,
  sshHostKeySummarySchema,
  sshHostProbeKeySchema,
  sshHostSetJumpsInputSchema,
  sshHostSummarySchema,
  sshHostTestOutputSchema,
  sshHostTrustKeyInputSchema,
  sshHostsListOutputSchema,
} from '../../src/index.js';

/**
 * SSH 运维 shared 契约（D152，docs/design/65-ssh-ops.md）：
 * 审批 kind / payload、10 个 RPC 方法、`ssh.host_status` 事件、主机展示快照与
 * 「不接收 publicKey / 不泄漏密钥」的严格形状。此处 pin 的形状就是 core 实现与
 * 渲染层共用的唯一事实来源。
 */

const hostKey = {
  keyType: 'ssh-ed25519',
  fingerprintSha256: 'SHA256:5Xk3h0n0t4ex4mpl3f1ngerpr1nt',
  source: 'user_pin',
  createdAt: 1,
  updatedAt: 2,
} as const;

const host = {
  id: 'ssh_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  instanceId: 'pli_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  label: '生产机',
  host: '10.0.0.5',
  port: 22,
  username: 'deploy',
  authMethod: 'private_key',
  defaultShell: null,
  tags: 'prod,web',
  notes: '',
  verifiedAt: 1_700_000_000_000,
  status: 'ready',
  keys: [hostKey],
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
} as const;

const payload = {
  hostId: host.id,
  hostLabel: host.label,
  host: host.host,
  port: 22,
  username: 'deploy',
  hostUpdatedAt: 1_700_000_000_000,
  chain: [],
  command: 'uptime && df -h',
  commandSha256: 'a'.repeat(64),
  reason: '检查负载与磁盘',
  durations: ['once'],
} as const;

describe('SSH approval contracts (D152 §9.1)', () => {
  it('registers ssh_exec / ssh_sftp as approval kinds', () => {
    expect(approvalKindSchema.parse('ssh_exec')).toBe('ssh_exec');
    expect(approvalKindSchema.parse('ssh_sftp')).toBe('ssh_sftp');
    // 既有 kind 不受影响。
    expect(approvalKindSchema.parse('worktree_apply')).toBe('worktree_apply');
  });

  it('accepts a complete ssh_exec payload (chain / durations are required fields)', () => {
    const parsed = sshExecApprovalPayloadSchema.parse({
      ...payload,
      chain: [{ hostId: 'ssh_jump', label: '跳板', host: '10.0.0.1', port: 22, username: 'ops' }],
      cwd: '/srv/app',
      timeoutMs: 120_000,
      tainted: true,
      taintedSince: 1_700_000_000_000,
    });
    expect(parsed.chain).toHaveLength(1);
    expect(parsed.cwd).toBe('/srv/app');
    expect(parsed.tainted).toBe(true);

    // P0 core 必须显式传 [] / ['once']；schema 不给默认值（P1 链路不能被静默隐藏）。
    expect(sshExecApprovalPayloadSchema.parse(payload).chain).toEqual([]);
    expect(sshExecApprovalPayloadSchema.parse(payload).durations).toEqual(['once']);
  });

  it('rejects a missing commandSha256, an overlong command and non-SSH durations', () => {
    const withoutHash: Record<string, unknown> = { ...payload };
    delete withoutHash.commandSha256;
    expect(sshExecApprovalPayloadSchema.safeParse(withoutHash).success).toBe(false);
    const withoutChain: Record<string, unknown> = { ...payload };
    delete withoutChain.chain;
    expect(sshExecApprovalPayloadSchema.safeParse(withoutChain).success).toBe(false);
    const withoutDurations: Record<string, unknown> = { ...payload };
    delete withoutDurations.durations;
    expect(sshExecApprovalPayloadSchema.safeParse(withoutDurations).success).toBe(false);
    expect(
      sshExecApprovalPayloadSchema.safeParse({ ...payload, command: 'x'.repeat(16_385) }).success,
    ).toBe(false);
    expect(
      sshExecApprovalPayloadSchema.safeParse({ ...payload, commandSha256: 'A'.repeat(64) }).success,
    ).toBe(false);
    // `task` / `command` 是别的审批 kind 的时长；SSH 只有 once / conversation / bot。
    expect(
      sshExecApprovalPayloadSchema.safeParse({ ...payload, durations: ['task'] }).success,
    ).toBe(false);
    expect(sshExecApprovalPayloadSchema.safeParse({ ...payload, durations: [] }).success).toBe(
      false,
    );
    // cwd 必须是绝对 POSIX 路径（相对路径 / 空串 / 控制字符拒绝）。
    expect(sshExecApprovalPayloadSchema.safeParse({ ...payload, cwd: 'srv/app' }).success).toBe(
      false,
    );
    expect(sshExecApprovalPayloadSchema.safeParse({ ...payload, cwd: '' }).success).toBe(false);
    expect(
      sshExecApprovalPayloadSchema.safeParse({ ...payload, cwd: '/srv/app\nrm -rf /' }).success,
    ).toBe(false);
    expect(sshExecApprovalPayloadSchema.safeParse({ ...payload, cwd: '/srv/app' }).success).toBe(
      true,
    );
    // 密钥材料不是 payload 的合法字段（strictObject）。
    expect(
      sshExecApprovalPayloadSchema.safeParse({ ...payload, privateKey: '-----BEGIN' }).success,
    ).toBe(false);
  });
});

describe('SSH SFTP approval contract (D152 §9.1 / §15 P1)', () => {
  const sftpPayload = {
    hostId: host.id,
    hostLabel: host.label,
    host: host.host,
    port: 22,
    username: 'deploy',
    hostUpdatedAt: 1_700_000_000_000,
    chain: [],
    operation: 'read',
    remotePath: '/srv/app.log',
    overwrite: false,
    localPath: '/home/user/.kepcup/workspaces/bot/conv/.ssh-transfers/run_1/app.log',
    sizeBytes: 4096,
    reason: '读取日志',
    durations: ['once'],
  } as const;

  it('accepts read / write payloads and pins the transfer limits', () => {
    expect(sshSftpApprovalPayloadSchema.parse(sftpPayload)).toMatchObject({
      operation: 'read',
      remotePath: '/srv/app.log',
      sizeBytes: 4096,
    });
    expect(
      sshSftpApprovalPayloadSchema.parse({
        ...sftpPayload,
        operation: 'write',
        localPath: '/workspace/report.txt',
      }).operation,
    ).toBe('write');
    expect(SSH_SFTP_MAX_FILE_BYTES).toBe(32 * 1024 * 1024);
    expect(SSH_SFTP_TRANSFER_DIR).toBe('.ssh-transfers');
  });

  it('requires chain / durations / operation and an absolute POSIX remotePath', () => {
    for (const key of ['chain', 'durations', 'operation', 'remotePath', 'overwrite'] as const) {
      const copy: Record<string, unknown> = { ...sftpPayload };
      delete copy[key];
      expect(sshSftpApprovalPayloadSchema.safeParse(copy).success, key).toBe(false);
    }
    expect(
      sshSftpApprovalPayloadSchema.safeParse({ ...sftpPayload, overwrite: 'yes' }).success,
    ).toBe(false);
    expect(
      sshSftpApprovalPayloadSchema.safeParse({ ...sftpPayload, remotePath: 'srv/app.log' }).success,
    ).toBe(false);
    expect(sshSftpApprovalPayloadSchema.safeParse({ ...sftpPayload, remotePath: '' }).success).toBe(
      false,
    );
    expect(
      sshSftpApprovalPayloadSchema.safeParse({
        ...sftpPayload,
        remotePath: '/srv/app.log\nrm -rf /',
      }).success,
    ).toBe(false);
    expect(
      sshSftpApprovalPayloadSchema.safeParse({
        ...sftpPayload,
        remotePath: `/${'x'.repeat(4096)}`,
      }).success,
    ).toBe(false);
    expect(
      sshSftpApprovalPayloadSchema.safeParse({ ...sftpPayload, durations: ['task'] }).success,
    ).toBe(false);
    expect(
      sshSftpApprovalPayloadSchema.safeParse({ ...sftpPayload, operation: 'delete' }).success,
    ).toBe(false);
    // strictObject: no credential / stray fields.
    expect(
      sshSftpApprovalPayloadSchema.safeParse({ ...sftpPayload, privateKey: '-----BEGIN' }).success,
    ).toBe(false);
    expect(sshSftpApprovalPayloadSchema.safeParse({ ...sftpPayload, sizeBytes: -1 }).success).toBe(
      false,
    );
  });
});

describe('SSH host snapshots (D152 §6.3 / §7.4)', () => {
  it('exposes the documented status enum and keeps key rows publicKey-free', () => {
    expect(SSH_HOST_STATUS_VALUES).toContain('verifying_host_key');
    expect(SSH_HOST_STATUS_VALUES).toContain('host_key_mismatch');
    expect(
      sshHostProbeKeySchema.parse({
        keyType: hostKey.keyType,
        fingerprintSha256: hostKey.fingerprintSha256,
      }),
    ).toEqual({
      keyType: hostKey.keyType,
      fingerprintSha256: hostKey.fingerprintSha256,
    });
    // 主机密钥展示行不允许出现 publicKey / 私钥内容（strictObject）。
    expect(sshHostKeySummarySchema.safeParse(hostKey).success).toBe(true);
    expect(
      sshHostKeySummarySchema.safeParse({ ...hostKey, publicKey: 'AAAAB3NzaC1yc2E' }).success,
    ).toBe(false);
    expect(sshHostKeySummarySchema.safeParse({ ...hostKey, privateKey: 'secret' }).success).toBe(
      false,
    );
  });

  it('parses the host summary / list output and rejects credential fields', () => {
    expect(sshHostSummarySchema.parse(host)).toMatchObject({
      id: host.id,
      status: 'ready',
      keys: [hostKey],
    });
    expect(sshHostsListOutputSchema.parse({ hosts: [host] }).hosts).toHaveLength(1);
    expect(sshHostSummarySchema.safeParse({ ...host, password: 'hunter2' }).success).toBe(false);
    expect(sshHostSummarySchema.safeParse({ ...host, port: 0 }).success).toBe(false);
    expect(sshHostSummarySchema.safeParse({ ...host, port: 70_000 }).success).toBe(false);
    expect(sshHostSummarySchema.safeParse({ ...host, status: 'sleeping' }).success).toBe(false);
  });

  it('host key trust input never accepts a public key (core re-probes and persists)', () => {
    const input = {
      hostId: host.id,
      keyType: 'ssh-ed25519',
      fingerprintSha256: hostKey.fingerprintSha256,
    };
    expect(sshHostTrustKeyInputSchema.parse(input)).toEqual(input);
    expect(
      sshHostTrustKeyInputSchema.safeParse({ ...input, publicKey: 'AAAAB3NzaC1yc2E' }).success,
    ).toBe(false);
    expect(sshHostTrustKeyInputSchema.safeParse({ ...input, fingerprintSha256: '' }).success).toBe(
      false,
    );
  });

  it('test output carries probe keys and an optional mismatch pair', () => {
    const key = { keyType: hostKey.keyType, fingerprintSha256: hostKey.fingerprintSha256 };
    const result = sshHostTestOutputSchema.parse({
      hostId: host.id,
      status: 'host_key_mismatch',
      presentedKeys: [key],
      needsHostKey: false,
      mismatch: { expected: [key], presented: [{ ...key, fingerprintSha256: 'SHA256:new' }] },
      errorCode: 'SSH_HOST_KEY_MISMATCH',
    });
    expect(result.mismatch?.presented[0]?.fingerprintSha256).toBe('SHA256:new');
    expect(
      sshHostTestOutputSchema.safeParse({
        hostId: host.id,
        status: 'unverified',
        presentedKeys: [],
        needsHostKey: true,
      }).success,
    ).toBe(true);
    // D152 审查修正：跳板失败只回失败跳点；strictObject 不接受夹带别的东西。
    const withFailedHop = sshHostTestOutputSchema.parse({
      hostId: host.id,
      status: 'unverified',
      presentedKeys: [],
      needsHostKey: false,
      failedHop: { hostId: 'ssh_jump', label: '跳板机' },
      errorCode: 'SSH_HOST_UNVERIFIED',
    });
    expect(withFailedHop.failedHop).toEqual({ hostId: 'ssh_jump', label: '跳板机' });
    expect(
      sshHostTestOutputSchema.safeParse({
        hostId: host.id,
        status: 'unverified',
        presentedKeys: [],
        needsHostKey: false,
        failedHop: { hostId: 'ssh_jump', label: '跳板机', fingerprintSha256: 'SHA256:x' },
      }).success,
    ).toBe(false);
    // errorCode 是稳定枚举，不允许自由字符串漂移。
    expect(
      sshHostTestOutputSchema.safeParse({
        hostId: host.id,
        status: 'error',
        presentedKeys: [],
        needsHostKey: false,
        errorCode: 'SOMETHING_ELSE',
      }).success,
    ).toBe(false);
  });

  it('jump chains are capped at the documented depth', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `ssh_jump${i}`);
    expect(
      sshHostSetJumpsInputSchema.safeParse({
        hostId: host.id,
        jumpHostIds: ids(SSH_MAX_JUMP_DEPTH),
      }).success,
    ).toBe(true);
    expect(
      sshHostSetJumpsInputSchema.safeParse({
        hostId: host.id,
        jumpHostIds: ids(SSH_MAX_JUMP_DEPTH + 1),
      }).success,
    ).toBe(false);
    // P0 只接受空数组（非空由 core 返回 SSH_JUMP_NOT_SUPPORTED，不是 schema 错误）。
    expect(sshHostSetJumpsInputSchema.safeParse({ hostId: host.id, jumpHostIds: [] }).success).toBe(
      true,
    );
  });

  it('grant summaries keep only the redacted preview', () => {
    const grant = {
      id: 'sshg_01ARZ3NDEKTSV4RRFFQ69G5FAV',
      botId: 'bot_1',
      hostId: host.id,
      conversationId: null,
      verb: 'exec',
      actionPreview: 'uptime',
      createdAt: 1,
      expiresAt: 2,
      lastUsedAt: null,
      revokedAt: null,
    };
    expect(sshGrantSummarySchema.parse(grant)).toMatchObject({
      verb: 'exec',
      conversationId: null,
    });
    expect(sshGrantSummarySchema.safeParse({ ...grant, action_hash: 'deadbeef' }).success).toBe(
      false,
    );
    expect(sshGrantSummarySchema.safeParse({ ...grant, verb: 'sudo' }).success).toBe(false);
    expect(
      sshGrantSummarySchema.safeParse({ ...grant, actionPreview: 'x'.repeat(513) }).success,
    ).toBe(false);
  });
});

describe('SSH RPC / event registration (D152 §5.2 / §7.4)', () => {
  const SSH_METHODS = [
    'ssh.hosts.list',
    'ssh.hosts.test',
    'ssh.hosts.trustKey',
    'ssh.hosts.replaceKey',
    'ssh.hosts.listKeys',
    'ssh.hosts.setJumps',
    'ssh.botHosts.list',
    'ssh.botHosts.set',
    'ssh.grants.list',
    'ssh.grants.revoke',
  ] as const;

  it('registers all ten methods with Zod input / output schemas', () => {
    for (const name of SSH_METHODS) {
      const entry = rpcMethodSchemas[name];
      expect(entry, `${name} is missing from rpcMethodSchemas`).toBeDefined();
      expect(typeof entry.input.safeParse, `${name} input`).toBe('function');
      expect(typeof entry.output.safeParse, `${name} output`).toBe('function');
      expect(APP_RPC_METHODS).toContain(name);
    }
    // 无参方法走 void 输入（与仓库其它 list 方法一致）。
    expect(rpcMethodSchemas['ssh.hosts.list'].input.safeParse(undefined).success).toBe(true);
    expect(rpcMethodSchemas['ssh.hosts.list'].output.safeParse({ hosts: [host] }).success).toBe(
      true,
    );
    // 授权列表筛选字段都可缺省；strictObject 拒绝未知筛选键。
    expect(rpcMethodSchemas['ssh.grants.list'].input.safeParse({}).success).toBe(true);
    expect(rpcMethodSchemas['ssh.grants.list'].input.safeParse({ botId: 'bot_1' }).success).toBe(
      true,
    );
    expect(
      rpcMethodSchemas['ssh.grants.list'].input.safeParse({ botId: 'bot_1', verb: 'exec' }).success,
    ).toBe(false);
    expect(
      rpcMethodSchemas['ssh.grants.revoke'].input.safeParse({ grantId: 'sshg_1' }).success,
    ).toBe(true);
    expect(rpcMethodSchemas['ssh.grants.revoke'].input.safeParse({}).success).toBe(false);
  });

  it('registers the ssh.host_status event with the status payload', () => {
    const schema = rpcEventSchemas['ssh.host_status'];
    expect(schema).toBeDefined();
    expect(schema.parse({ botId: null, hostId: host.id, status: 'ready', at: 1 })).toEqual({
      botId: null,
      hostId: host.id,
      status: 'ready',
      at: 1,
    });
    expect(
      schema.safeParse({ botId: 'bot_1', hostId: host.id, status: 'auth_failed', at: 1 }).success,
    ).toBe(true);
    // detail 是脱敏文案，仍受长度约束；未知 status 拒绝。
    expect(
      schema.safeParse({
        botId: null,
        hostId: host.id,
        status: 'error',
        detail: 'x'.repeat(501),
        at: 1,
      }).success,
    ).toBe(false);
    expect(
      schema.safeParse({ botId: null, hostId: host.id, status: 'online', at: 1 }).success,
    ).toBe(false);
    expect(schema.safeParse({ hostId: host.id, status: 'ready', at: 1 }).success).toBe(false);
  });
});
