import { z } from 'zod';
import { AppError, sshHostsListOutputSchema } from '@kepcup/shared';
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
 * `ssh.*`（D152，65 号文档 §5.4）。Phase 1 只开放只读主机列表；探测 / 信任 / 跳板
 * （`ssh.hosts.test` / `trustKey` / `replaceKey` / `listKeys` / `setJumps`）与 Bot 绑定 /
 * grant 在 Phase 2/3 落地。返回值只有展示快照：没有私钥 / 密码，known host 行只回
 * key type + 指纹（不含 public key）。
 */
export function bindSshMethods(services: CoreServices): Record<string, RpcMethodSpec> {
  const sshHosts = () => {
    // headless / team 装配不启用 SSH 运维（fail closed，见 start.ts `sshOps`）。
    if (services.sshHosts === null) {
      throw new AppError('SSH_UNSUPPORTED_HOST', 'SSH 运维未启用');
    }
    return services.sshHosts;
  };
  return {
    'ssh.hosts.list': method(voidInput, sshHostsListOutputSchema, async () => ({
      hosts: await sshHosts().listSummaries(),
    })),
  };
}
