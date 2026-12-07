import { z } from 'zod';
import {
  AppError,
  okOutputSchema,
  sshHostListKeysInputSchema,
  sshHostListKeysOutputSchema,
  sshHostReplaceKeyInputSchema,
  sshHostSetJumpsInputSchema,
  sshHostTestInputSchema,
  sshHostTestOutputSchema,
  sshHostTrustKeyInputSchema,
  sshHostsListOutputSchema,
} from '@kepcup/shared';
import type { CoreServices } from '../start.js';
import type { RpcMethodSpec } from './server.js';

const voidInput = z.void();

function method<I extends z.ZodType, O extends z.ZodType>(
  input: I,
  output: O,
  handle: (value: z.infer<I>) => Promise<z.infer<O>>,
): RpcMethodSpec {
  return { input, output, handle: handle as (value: unknown) => Promise<unknown> };
}

/**
 * `ssh.*`（D152，65 号文档 §5.4 / §6.3 / §7.4 / §9.5）。
 *
 * Phase 2 开放：主机列表 / 测试连接 / host key 信任（pin / 替换）/ key 列表 / 跳板占位。
 * Bot 绑定与 grant 在 Phase 3。所有返回值只有展示快照：没有私钥 / 密码，known host 行
 * 只回 key type + 指纹（不含 public key）；`trustKey` / `replaceKey` 不接收 publicKey，
 * core 会重新探测后再落库。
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
    // P0 建了表但没有链：空数组是显式“清空”（幂等 ok），非空 fail closed。
    // 先走 sshOps gate（disabled → SSH_UNSUPPORTED_HOST），再校验 host 仍 live。
    'ssh.hosts.setJumps': method(sshHostSetJumpsInputSchema, okOutputSchema, async (value) => {
      const host = await sshHosts().get(value.hostId);
      if (host === null) {
        throw new AppError('SSH_HOST_UNKNOWN', 'SSH 主机不存在或已删除');
      }
      if (value.jumpHostIds.length > 0) {
        throw new AppError('SSH_JUMP_NOT_SUPPORTED', '当前版本不支持跳板链');
      }
      return { ok: true as const };
    }),
  };
}
