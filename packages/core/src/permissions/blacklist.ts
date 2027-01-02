/**
 * 完全控制（bypass）档的黑名单（docs/design/13-permissions.md「权限级别」）。
 *
 * 「完全控制」= 黑名单模式：不在黑名单上的请求直接放行（不再弹任何审批卡），
 * 命中黑名单的直接拒绝并把原因作为工具错误返回。黑名单不是另起一套规则，而是
 * 把已有的硬拒绝规则收敛到这一处显式定义。条目按**执行点**分两类（`enforcedAt`）：
 *
 * - `approvals`：`ApprovalsService` 的 bypass 判定（`#bypassBlacklistVerdict`）
 *   或自动决定底线直接执行——`command-guard.ts` 的硬拒绝（`catastrophicCommandVerdict`
 *   里 `hard: true` 的两类：硬灾难性命令 / 关键应用数据破坏；`hard: false` 的歧义项
 *   不算黑名单）、`ssh/fence.ts` 对本地命令文本的 SSH 围栏拒绝（直连 `ssh` / `scp`
 *   / `sftp` / 带远端目标的 `rsync`、触及 `~/.ssh`），以及 `git_remote` / `agent_tool`
 *   的数据目录底线（未知目标 / 目标无法判定按 fail-closed 拒绝）。
 * - `gateway`：执行入口（工具网关）的硬底线，先于审批（也先于 bypass）执行——
 *   `~/.ssh` 路径访问的 `ssh-fence/ssh-dir`（文件工具 / 命令路径检查）与 `git_remote`
 *   的 SSH 传输 / git 配置覆盖 `ssh-fence/git-transport`。它们不在
 *   `#bypassBlacklistVerdict` 里重复判定，但同样是「完全控制也不放行」的黑名单条目。
 *
 * SSH 例行门（`ssh/routine-gate.ts` 的破坏性模式）只决定「能否给持续授权」，不是
 * 执行前的硬拒绝，不进黑名单。
 */

import { catastrophicCommandVerdict, type CommandGuardOptions } from './command-guard.js';
import { sshCommandFence, sshFenceDeniedMessage, type GitRemoteResolver } from '../ssh/fence.js';

/** 黑名单分类（审计与文案用）。 */
export type BlacklistCategory = 'catastrophic' | 'critical-data' | 'ambiguous' | 'ssh-fence';

/** 黑名单条目的执行点：approvals 的 bypass 判定，或 gateway 执行入口的硬底线。 */
export type BlacklistEnforcedAt = 'approvals' | 'gateway';

export interface BlacklistVerdict {
  /** 沿用现有错误码：硬灾难性 / 关键应用数据破坏 / SSH 围栏。 */
  code: 'CATASTROPHIC_COMMAND' | 'COMMAND_GUARD_BLOCKED' | 'SSH_FENCE';
  category: BlacklistCategory;
  /** 可读拒绝原因（直接作为工具结果里的错误文案）。 */
  reason: string;
}

/** 黑名单条目清单（文档 / 审计 / 测试共用的显式定义）。 */
export const BLACKLIST_RULES: ReadonlyArray<{
  id: string;
  category: BlacklistCategory;
  /** 执行点：approvals 的 bypass 判定，或 gateway 执行入口的硬底线（先于审批执行）。 */
  enforcedAt: BlacklistEnforcedAt;
  source: string;
  summary: string;
}> = [
  {
    id: 'command-guard/catastrophic',
    category: 'catastrophic',
    enforcedAt: 'approvals',
    source: 'packages/core/src/permissions/command-guard.ts',
    summary: '硬灾难性命令：删除 / 破坏根目录、家目录、系统树、原始磁盘、fork 炸弹等',
  },
  {
    id: 'command-guard/critical-data',
    category: 'critical-data',
    enforcedAt: 'approvals',
    source: 'packages/core/src/permissions/command-guard.ts',
    summary:
      '关键应用数据破坏：写入 / 删除 / 改权限应用数据目录（~/.kepcup）里的数据库、配置、日志、备份',
  },
  {
    id: 'ssh-fence/direct-ssh',
    category: 'ssh-fence',
    enforcedAt: 'approvals',
    source: 'packages/core/src/ssh/fence.ts',
    summary:
      'ssh-ops Bot 的 bash / 沙箱外命令直连 ssh / scp / sftp / sshpass 等，或带远端目标的 rsync',
  },
  {
    id: 'ssh-fence/ssh-dir',
    category: 'ssh-fence',
    enforcedAt: 'approvals',
    source: 'packages/core/src/ssh/fence.ts',
    summary: '命令文本 / 文件路径触及 ~/.ssh（私钥与 known_hosts 只走宿主 broker）',
  },
  {
    id: 'ssh-fence/git-transport',
    category: 'ssh-fence',
    enforcedAt: 'gateway',
    source: 'packages/core/src/ssh/fence.ts',
    summary: 'git_remote 使用非 github.com 的 SSH 传输或覆盖 git 配置（只会指向 ssh 命令）',
  },
  {
    id: 'data-dir/git-remote',
    category: 'critical-data',
    enforcedAt: 'approvals',
    source: 'packages/core/src/permissions/approvals.ts',
    summary: 'git 远程操作的 URL / 参数 / cwd 触及应用数据目录',
  },
  {
    id: 'data-dir/agent-tool',
    category: 'critical-data',
    enforcedAt: 'approvals',
    source: 'packages/core/src/permissions/approvals.ts',
    summary: '外部智能体工具请求触及应用数据目录，或目标无法判定（fail closed）',
  },
];

/**
 * 命令文本过黑名单（硬灾难性 / 关键应用数据破坏）。非硬拦截（`hard: false`
 * 的歧义项）不算黑名单：它们交给沙箱外的固定确认流程，因此也不在
 * `BLACKLIST_RULES` 清单里（此前列入的 `command-guard/ambiguous` 已按此移除）。
 */
export function blacklistCommandVerdict(
  command: string,
  options: CommandGuardOptions,
): BlacklistVerdict | null {
  const guard = catastrophicCommandVerdict(command, options);
  if (!guard.blocked || guard.hard === false) return null;
  const category: BlacklistCategory =
    guard.category === 'catastrophic' ? 'catastrophic' : 'critical-data';
  return {
    code: category === 'catastrophic' ? 'CATASTROPHIC_COMMAND' : 'COMMAND_GUARD_BLOCKED',
    category,
    reason: guard.reason ?? '该命令已被安全策略拒绝',
  };
}

/**
 * SSH 围栏硬拒绝（ssh-ops Bot 直连 SSH / 触及 ~/.ssh）。只在围栏对该 Bot
 * 生效时调用（由网关 / approvals 的 `sshFence` 谓词决定）。
 */
export function blacklistSshFenceVerdict(
  command: string,
  platform: string,
  homeDir: string,
  resolveGitRemote?: GitRemoteResolver,
): BlacklistVerdict | null {
  const verdict = sshCommandFence(
    command,
    platform,
    homeDir,
    resolveGitRemote !== undefined ? { resolveGitRemote } : undefined,
  );
  if (!verdict.blocked) return null;
  return {
    code: 'SSH_FENCE',
    category: 'ssh-fence',
    reason: sshFenceDeniedMessage(verdict),
  };
}
