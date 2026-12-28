/**
 * 「团队服务器」连接流程的纯逻辑（设置卡步骤一：地址 → 健康检查）。
 *
 * 组件只负责把结果画出来；地址预检与「探测结果 → 失败原因」的映射放在这里，
 * node 环境可直接单测（不加载 Svelte / DOM）。
 */

import type { TeamServerEntry, TeamServerProbeResult } from './platform-team-servers';

/**
 * 地址校验（与主进程 normalizeTeamServerUrl 同口径的轻量前端预检）：trim、
 * 只允许 http(s)、禁止内嵌用户名密码；query / hash 剥掉，保留 path。
 */
export function normalizeTeamServerAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    return parsed.origin + (parsed.pathname === '/' ? '' : parsed.pathname);
  } catch {
    return null;
  }
}

/** 健康检查失败类别（设置卡弹框按类别出文案；detail 是主进程给的原始原因）。 */
export type TeamServerProbeFailureKind = 'unreachable' | 'personal' | 'unknown';

export interface TeamServerProbeFailure {
  kind: TeamServerProbeFailureKind;
  detail: string | null;
}

/**
 * 探测结果 → 失败原因；`null` = 健康检查通过，可以登记并进入登录步骤。
 * `kind='team'` 的未认证（401/403）算通过：那正是待登录的团队服务器。
 */
export function probeFailureOf(result: TeamServerProbeResult): TeamServerProbeFailure | null {
  if (!result.reachable) return { kind: 'unreachable', detail: result.detail ?? null };
  if (result.kind === 'personal') return { kind: 'personal', detail: result.detail ?? null };
  if (result.kind !== 'team') return { kind: 'unknown', detail: result.detail ?? null };
  return null;
}

/**
 * 已保存条目「刷新」按钮的状态判定：
 * - 停用 → `disabled`（停用条目不提供重连入口；不因点击而启用）；
 * - 本地有操作在途（`pending`：该服务器正在刷新或其它写操作占用）或平台仍在
 *   连接循环（connecting / error）→ `loading`（按钮加载态并禁用，避免重复
 *   触发；error 只在快速重试之间瞬时存在，文案已按「连接中」处理）；
 * - 其余（connected / unreachable / unauthenticated / idle）→ `ready`。
 */
export function serverRefreshState(
  server: Pick<TeamServerEntry, 'enabled' | 'status'>,
  pending: boolean,
): 'disabled' | 'loading' | 'ready' {
  if (!server.enabled) return 'disabled';
  if (pending || server.status === 'connecting' || server.status === 'error') return 'loading';
  return 'ready';
}

export type ServerRefreshOutcome =
  { outcome: 'skipped' } | { outcome: 'done' } | { outcome: 'failed'; error: unknown };

export type PendingHashes = {
  has(hash: string): boolean;
  add(hash: string): void;
  delete(hash: string): boolean;
};

/**
 * 执行条目「刷新 / 重连」：
 * - `pending` 由调用方按 serverHash 维度维护在途集合（多服务器同时刷新互不覆盖）；
 * - 状态非 `ready`（停用 / 平台 connecting·error / 本地其它操作 busy / 该 hash 已在
 *   刷新）时直接跳过；
 * - 失败捕获为 `failed` 交调用方 toast；无论成功失败都在 finally 清理该 hash。
 */
export async function runServerRefresh(
  server: Pick<TeamServerEntry, 'serverHash' | 'enabled' | 'status'>,
  pending: PendingHashes,
  busy: boolean,
  reconcile: (serverHash: string) => Promise<void>,
): Promise<ServerRefreshOutcome> {
  const { serverHash } = server;
  if (serverRefreshState(server, busy || pending.has(serverHash)) !== 'ready') {
    return { outcome: 'skipped' };
  }
  pending.add(serverHash);
  try {
    await reconcile(serverHash);
    return { outcome: 'done' };
  } catch (error) {
    return { outcome: 'failed', error };
  } finally {
    pending.delete(serverHash);
  }
}
