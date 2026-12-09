import type { Bot, HandoverAction, SshHostSummary } from '@kepcup/shared';
import type { HandoverAdapter, HandoverContext, HandoverEntry } from '../types.js';
import { keyId } from './common.js';

/**
 * SSH 主机绑定（D152，docs/design/65-ssh-ops.md §9.6）。
 *
 * 移交一项 = 把 `ssh_host_bots` 的一行从来源 Bot 移到接手方：先绑 B、再解 A
 * （不留空窗），两边会话都断。**命令授权（`ssh_host_grants`）不随行**：解 A
 * 时撤销 A 的 grants，B 执行同样的命令仍需重新审批 / 新建 grant。主机本身是
 * 宿主库存，不属于任何 Bot——移交只改绑定，不删主机。
 *
 * 只提供「移交」（move）：共享主机（两个 Bot 同时绑定同一账号）在 SSH 的授权
 * 模型下等于给接手方一个默认可用目标，语义容易误读；用户仍可用
 * `ssh.botHosts.set` 显式共享。
 */

export interface SshAdapterDeps {
  hosts: {
    /** Live hosts bound to the bot, in `ssh.hosts.list` shape. */
    list(botId: string): Promise<SshHostSummary[]>;
    /** Live host by id; null = soft-deleted. */
    get(hostId: string): Promise<{ id: string } | null>;
    /** Idempotent bind; false = already bound. */
    bind(botId: string, hostId: string): Promise<boolean>;
    /** Idempotent unbind with grants revoke / session drop / `handover` revocation. */
    unbind(botId: string, hostId: string): Promise<boolean>;
    isBound(botId: string, hostId: string): Promise<boolean>;
    /**
     * D152 4B review: clear the TARGET's old grants / pending cards / session for
     * this host before the bind — a target that already had the host (shared) must
     * still re-approve every command.
     */
    prepareTarget(botId: string, hostId: string): Promise<void>;
  };
}

/** `user@host:port` — the same shape the settings page shows. */
function addressOf(host: SshHostSummary): string {
  return `${host.username}@${host.host}:${host.port}`;
}

export class SshAdapter implements HandoverAdapter {
  readonly type = 'ssh' as const;
  readonly stage = 4;
  readonly #deps: SshAdapterDeps;

  constructor(deps: SshAdapterDeps) {
    this.#deps = deps;
  }

  owns(key: string): boolean {
    return keyId(key, 'ssh') !== null;
  }

  async inventory(botId: string): Promise<HandoverEntry[]> {
    return (await this.#deps.hosts.list(botId)).map((host) => ({
      key: `ssh:${host.id}`,
      type: 'ssh' as const,
      label: `${host.label}（${addressOf(host)}）`,
      detail: host.verifiedAt === null ? '尚未确认主机密钥' : '已确认主机密钥',
      actions: ['move'],
      defaultAction: 'move',
      // Host labels are user text: keep the model from treating them as instructions.
      external: true,
    }));
  }

  async validate(
    ctx: HandoverContext,
    key: string,
    action: HandoverAction,
  ): Promise<string | null> {
    if (action !== 'move') return 'SSH 主机只能移交';
    const hostId = keyId(key, 'ssh') ?? '';
    if ((await this.#deps.hosts.get(hostId)) === null) return '这个 SSH 主机已被删除';
    if (!(await this.#deps.hosts.isBound(ctx.fromBot.id, hostId))) {
      return `${ctx.fromBot.name} 已不再负责这个 SSH 主机`;
    }
    return null;
  }

  async apply(
    ctx: HandoverContext & { toBot: Bot },
    key: string,
  ): Promise<{ result: Record<string, unknown> }> {
    const hostId = keyId(key, 'ssh') ?? '';
    // The target must re-approve: drop any capability it already had for this host
    // (old grants, pending cards, a stale shared session) BEFORE binding.
    await this.#deps.hosts.prepareTarget(ctx.toBot.id, hostId);
    // Bind B first (no window where nobody is responsible), then unbind A — the
    // unbind revokes A's command grants, drops both sessions and emits `handover`.
    const bound = await this.#deps.hosts.bind(ctx.toBot.id, hostId);
    await this.#deps.hosts.unbind(ctx.fromBot.id, hostId);
    return { result: { hostId, bound } };
  }

  async isApplied(ctx: HandoverContext & { toBot: Bot }, key: string): Promise<boolean> {
    const hostId = keyId(key, 'ssh') ?? '';
    if (!(await this.#deps.hosts.isBound(ctx.toBot.id, hostId))) return false;
    return !(await this.#deps.hosts.isBound(ctx.fromBot.id, hostId));
  }

  describe(entry: HandoverEntry, _action: HandoverAction, toName: string): string {
    return `把 SSH 主机 ${entry.label} 移交给 ${toName}（命令授权不随行，${toName} 执行时需要重新审批）`;
  }

  async warnings(ctx: HandoverContext): Promise<string[]> {
    return [
      '已有 SSH 命令授权不会随行：接手方执行同样的命令需要重新审批',
      `${ctx.fromBot.name} 之后不能再用这台主机，正在用它执行的任务会中断`,
    ];
  }
}
