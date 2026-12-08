import type { Stats } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import { z } from 'zod';
import {
  AppError,
  okOutputSchema,
  SSH_CONFIG_MAX_BYTES,
  sshBotHostsListInputSchema,
  sshBotHostsListOutputSchema,
  sshBotHostsSetInputSchema,
  sshGrantRevokeInputSchema,
  sshGrantsListInputSchema,
  sshGrantsListOutputSchema,
  sshHostListKeysInputSchema,
  sshHostListKeysOutputSchema,
  sshHostListJumpsInputSchema,
  sshHostListJumpsOutputSchema,
  sshHostParseConfigInputSchema,
  sshHostParseConfigOutputSchema,
  sshHostReplaceKeyInputSchema,
  sshHostSetJumpsInputSchema,
  sshHostTestInputSchema,
  sshHostTestOutputSchema,
  sshHostTrustKeyInputSchema,
  sshHostsListOutputSchema,
} from '@kepcup/shared';
import type { CoreServices } from '../start.js';
import { parseSshConfig } from '../ssh/import.js';
import type { RpcMethodSpec } from './server.js';

const voidInput = z.void();

function method<I extends z.ZodType, O extends z.ZodType>(
  input: I,
  output: O,
  handle: (value: z.infer<I>) => Promise<z.infer<O>>,
): RpcMethodSpec {
  return { input, output, handle: handle as (value: unknown) => Promise<unknown> };
}

/** `error.code` of an fs failure (Node errno string), without trusting the object. */
function fsErrorCodeOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

/** Maps read-only ssh_config import fs failures to stable AppError codes. */
function parseConfigFsError(error: unknown): AppError {
  switch (fsErrorCodeOf(error)) {
    case 'ENOENT':
    case 'ENOTDIR':
      return new AppError('NOT_FOUND', 'ssh config 文件不存在');
    case 'EACCES':
    case 'EPERM':
      return new AppError('INVALID_INPUT', '没有权限读取 ssh config 文件');
    case 'EISDIR':
      return new AppError('INVALID_INPUT', '选择的位置是目录，不是文件');
    case 'ELOOP':
      return new AppError('INVALID_INPUT', 'ssh config 是符号链接，请直接选择真实文件');
    default:
      return new AppError('INVALID_INPUT', '无法读取 ssh config 文件');
  }
}

/**
 * `ssh.*`（D152，65 号文档 §5.4 / §6.3 / §7.4 / §9.5）。
 *
 * Phase 2 开放：主机列表 / 测试连接 / host key 信任（pin / 替换）/ key 列表 / 跳板占位。
 * Phase 3C 开放：Bot 绑定（`ssh.botHosts.list` / `set`）与命令级授权（`ssh.grants.list` /
 * `revoke`）。所有返回值只有展示快照：没有私钥 / 密码，known host 行只回 key type + 指纹
 * （不含 public key）；grant 只回脱敏后的 `actionPreview`（不含 action hash / 命令原文）；
 * `trustKey` / `replaceKey` 不接收 publicKey，core 会重新探测后再落库。
 */
export function bindSshMethods(services: CoreServices): Record<string, RpcMethodSpec> {
  // headless / team 装配不启用 SSH 运维（fail closed，见 start.ts `sshOps`）。
  const sshHosts = () => {
    if (services.sshHosts === null) {
      throw new AppError('SSH_UNSUPPORTED_HOST', 'SSH 运维未启用');
    }
    return services.sshHosts;
  };
  const sshBroker = () => {
    if (services.sshBroker === null) {
      throw new AppError('SSH_UNSUPPORTED_HOST', 'SSH 运维未启用');
    }
    return services.sshBroker;
  };
  const sshKnownHosts = () => {
    if (services.sshKnownHosts === null) {
      throw new AppError('SSH_UNSUPPORTED_HOST', 'SSH 运维未启用');
    }
    return services.sshKnownHosts;
  };
  const sshHostGrants = () => {
    if (services.sshHostGrants === null) {
      throw new AppError('SSH_UNSUPPORTED_HOST', 'SSH 运维未启用');
    }
    return services.sshHostGrants;
  };
  /**
   * Binding RPCs only act on an existing, active Bot. A soft-deleted row is not a
   * Bot anymore (`bots.get` still returns it); the binding write must not land.
   */
  const assertActiveBot = async (botId: string): Promise<void> => {
    const domain = services.domain;
    const bot = domain === null ? null : await domain.bots.get(botId);
    if (bot === null) throw new AppError('NOT_FOUND', 'Bot 不存在');
    if (bot.status !== 'active') throw new AppError('INVALID_INPUT', 'Bot 已删除');
  };

  return {
    'ssh.hosts.list': method(voidInput, sshHostsListOutputSchema, async () => ({
      hosts: await sshHosts().listSummaries(),
    })),
    // 设置页「测试连接」：未知 / 不匹配指纹只握手不认证；已 pin 且匹配才认证。
    'ssh.hosts.test': method(sshHostTestInputSchema, sshHostTestOutputSchema, async (value) => {
      return await sshBroker().probe(value.hostId);
    }),
    'ssh.hosts.trustKey': method(sshHostTrustKeyInputSchema, okOutputSchema, async (value) => {
      await sshKnownHosts().trust(
        value.hostId,
        { keyType: value.keyType, fingerprintSha256: value.fingerprintSha256 },
        'user_pin',
      );
      return { ok: true as const };
    }),
    'ssh.hosts.replaceKey': method(sshHostReplaceKeyInputSchema, okOutputSchema, async (value) => {
      // 显式替换：删除同 host:port 的全部旧 pin，再写 presented 行。
      await sshKnownHosts().trust(
        value.hostId,
        { keyType: value.keyType, fingerprintSha256: value.fingerprintSha256 },
        'user_replaced',
      );
      return { ok: true as const };
    }),
    'ssh.hosts.listKeys': method(
      sshHostListKeysInputSchema,
      sshHostListKeysOutputSchema,
      async (value) => ({ keys: await sshKnownHosts().list(value.hostId) }),
    ),
    // Phase 5A（P1 ProxyJump）：跳板链写入口。校验 / 环检测 / 深度 / 链变化
    // 撤授权断会话都在 `SshHostsService.setJumps`；这里只做 sshOps gate。
    'ssh.hosts.setJumps': method(sshHostSetJumpsInputSchema, okOutputSchema, async (value) => {
      await sshHosts().setJumps(value.hostId, value.jumpHostIds);
      return { ok: true as const };
    }),
    // 回读链（Phase 5A，shared 契约 `sshHostListJumps*`）：未知 / 已删除主机
    // 返回 SSH_HOST_UNKNOWN。
    'ssh.hosts.listJumps': method(
      sshHostListJumpsInputSchema,
      sshHostListJumpsOutputSchema,
      async (value) => {
        const host = await sshHosts().get(value.hostId);
        if (host === null) {
          throw new AppError('SSH_HOST_UNKNOWN', 'SSH 主机不存在或已删除');
        }
        return { hostIds: await sshHosts().listJumps(host.id) };
      },
    ),
    // Phase 5C（P1 主机导入，§15）：只读解析用户显式选择的 `ssh_config`。只返回
    // host / port / user / IdentityFile 提示——不读密钥文件、不导入 ProxyCommand /
    // ProxyJump / StrictHostKeyChecking / UserKnownHostsFile 等改变信任 / 路由的指令。
    // 输入 256 KiB 上限；审计只写路径、候选数与跳过数（不写内容 / IdentityFile 内容）。
    // 文件读取：lstat 先拒绝符号链接 / 目录 / 非普通文件，open 后 fstat 再校验大小，
    // 读后按真实字节数复核——避免 TOCTOU 下把超大 / 非普通文件读进来。
    'ssh.hosts.parseConfig': method(
      sshHostParseConfigInputSchema,
      sshHostParseConfigOutputSchema,
      async (value) => {
        // sshOps gate first: headless / team fail closed before touching the disk.
        sshHosts();
        let linkStats: Stats;
        try {
          linkStats = await lstat(value.path);
        } catch (error) {
          throw parseConfigFsError(error);
        }
        if (linkStats.isSymbolicLink()) {
          throw new AppError('INVALID_INPUT', 'ssh config 不能是符号链接，请直接选择真实文件');
        }
        if (!linkStats.isFile()) {
          throw new AppError('INVALID_INPUT', '选择的位置不是普通文件');
        }
        let handle: FileHandle;
        try {
          handle = await open(value.path, 'r');
        } catch (error) {
          throw parseConfigFsError(error);
        }
        let text: string;
        try {
          const stats = await handle.stat();
          if (!stats.isFile()) {
            throw new AppError('INVALID_INPUT', '选择的位置不是普通文件');
          }
          if (stats.size > SSH_CONFIG_MAX_BYTES) {
            throw new AppError(
              'INVALID_INPUT',
              `ssh config 超过 ${SSH_CONFIG_MAX_BYTES} 字节上限，未解析`,
            );
          }
          text = await handle.readFile({ encoding: 'utf8' });
        } catch (error) {
          if (error instanceof AppError) throw error;
          throw parseConfigFsError(error);
        } finally {
          await handle.close().catch(() => {
            // Closing a read-only handle is best-effort; the read already finished.
          });
        }
        // fstat 与 read 之间文件可能被替换 / 增长：按真实读到的字节再校验一次。
        if (Buffer.byteLength(text, 'utf8') > SSH_CONFIG_MAX_BYTES) {
          throw new AppError(
            'INVALID_INPUT',
            `ssh config 超过 ${SSH_CONFIG_MAX_BYTES} 字节上限，未解析`,
          );
        }
        const parsed = parseSshConfig(text);
        try {
          await services.domain?.audit.recordSystem('ssh_config_import_parsed', {
            path: value.path,
            count: parsed.candidates.length,
            ignored: parsed.ignoredHosts.length,
          });
        } catch {
          // Audit failures never break a read-only parse.
        }
        return { candidates: parsed.candidates };
      },
    ),

    // --- Bot ↔ 主机绑定（§4.3 / §9.6，Phase 3C） --------------------------------
    // 绑定只看 `ssh_host_bots`：项目叠加的插件启用不会自动绑定主机。写入是整集
    // 替换（去重；未知 / 已软删主机 SSH_HOST_UNKNOWN）；移除的 (bot, host) 会话由
    // `SshHostsService.setBindings` 断开，并记 `ssh_bot_bindings_changed` 审计。
    'ssh.botHosts.list': method(
      sshBotHostsListInputSchema,
      sshBotHostsListOutputSchema,
      async (value) => {
        // sshOps gate first: headless / team must answer SSH_UNSUPPORTED_HOST even
        // when the caller passes an unknown Bot id.
        const hosts = sshHosts();
        await assertActiveBot(value.botId);
        return { hostIds: await hosts.listBindings(value.botId) };
      },
    ),
    'ssh.botHosts.set': method(sshBotHostsSetInputSchema, okOutputSchema, async (value) => {
      const hosts = sshHosts();
      await assertActiveBot(value.botId);
      await hosts.setBindings(value.botId, value.hostIds);
      return { ok: true as const };
    }),

    // --- 命令级持续授权（§4.5 / §9.2，Phase 3C） --------------------------------
    // 列表只回 live（未撤销、未过期）展示行：`SshHostGrants.list` 的投影不含
    // actionHash / 命令原文（`actionPreview` 已脱敏 + 截断）。
    'ssh.grants.list': method(
      sshGrantsListInputSchema,
      sshGrantsListOutputSchema,
      async (value) => {
        const grants = sshHostGrants();
        if (value.botId !== undefined) await assertActiveBot(value.botId);
        return {
          grants: await grants.list({
            ...(value.botId !== undefined ? { botId: value.botId } : {}),
            ...(value.hostId !== undefined ? { hostId: value.hostId } : {}),
          }),
        };
      },
    ),
    // 撤销前先读 grant（缺失 / 已撤销 → NOT_FOUND），再撤销并断开该 (bot, host)
    // 会话：撤销过的授权不能借已有连接继续用。`ssh_grant_revoked` 审计由
    // SshHostGrants.revoke 自己写。
    //
    // D152 Phase 4A：撤销还会取消该 (bot, host) 的待决 ssh 审批（旧卡不能执行）并发
    // `grant_revoked` 撤销事件（中断用过这条授权的在途任务）。别的命令卡不动。
    'ssh.grants.revoke': method(sshGrantRevokeInputSchema, okOutputSchema, async (value) => {
      const grants = sshHostGrants();
      const grant = await grants.get(value.grantId);
      if (grant === null || grant.revokedAt !== null) {
        throw new AppError('NOT_FOUND', '授权不存在或已撤销');
      }
      const revoked = await grants.revoke(value.grantId);
      if (!revoked) throw new AppError('NOT_FOUND', '授权不存在或已撤销');
      await services.sshBroker?.disconnect(grant.botId, grant.hostId);
      const domain = services.domain;
      await domain?.approvals.cancelPendingForSshHost(grant.hostId, grant.botId);
      const count =
        (await domain?.revocations.emit({
          scope: 'ssh',
          reason: 'grant_revoked',
          botIds: [grant.botId],
          hostId: grant.hostId,
          grantId: grant.id,
        })) ?? 0;
      if (count > 0) {
        services.events.emit('tasks.interrupted', {
          count,
          reason: 'ssh_revoked',
          scope: 'ssh',
        });
      }
      return { ok: true as const };
    }),
  };
}
