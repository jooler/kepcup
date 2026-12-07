import { connections, serverHashOf, type SourceId } from '$lib/rpc/connections.svelte';
import { teamContext } from './team-context.svelte';
import { botCapabilitiesOf } from './team-bots.svelte';

/**
 * 多团队服务器下的「新建服务端 Bot」来源判定（+ 菜单 → 对话区选择页）：
 * 连接了多台团队服务器时，新建前必须先选服务器；只有一台时不弹选择页，
 * 维持原直建流程。
 *
 * 候选 = 当前已连接（status === 'connected'）的团队来源：本机（'local'）只在
 * web 团队端点作为同源服务器出现，桌面融合视图里永远排除。公开档还要求成员面
 * `canCreatePublicBot`（旧服务端没有该字段 → 不可选，与 + 菜单的显隐同口径）。
 */

export type TeamBotCreateMode = 'private' | 'public';

/** One server the "+" panel can create a member-side Bot on. */
export interface TeamBotCreateSource {
  source: SourceId;
  /** null only for the web team endpoint (the same-origin core is the server). */
  serverHash: string | null;
  name: string;
  url: string;
  /** Public mode: the member may create public Bots on this server. */
  allowed: boolean;
}

export interface TeamBotCreateSourceOption {
  source: SourceId;
  serverHash: string | null;
  connected: boolean;
  name: string;
  url: string;
  canCreatePublic: boolean;
}

/**
 * Pure selection rule: keep connected sources, in input order; `allowed` is
 * mode-dependent (private is always allowed).
 */
export function resolveTeamBotCreateSources(
  mode: TeamBotCreateMode,
  options: readonly TeamBotCreateSourceOption[],
): TeamBotCreateSource[] {
  const result: TeamBotCreateSource[] = [];
  for (const option of options) {
    if (!option.connected) continue;
    result.push({
      source: option.source,
      serverHash: option.serverHash,
      name: option.name,
      url: option.url,
      allowed: mode === 'private' || option.canCreatePublic,
    });
  }
  return result;
}

/** Reactive wrapper: every connected team source plus its per-mode eligibility. */
export function teamBotCreateSources(mode: TeamBotCreateMode): TeamBotCreateSource[] {
  // web 团队端点：同源 core 即唯一服务器（没有桌面融合的 connections.sources）。
  if (teamContext.active) {
    return resolveTeamBotCreateSources(mode, [
      {
        source: 'local',
        serverHash: null,
        connected: true,
        name: teamContext.serverName,
        url: '',
        canCreatePublic: botCapabilitiesOf('local')?.canCreatePublicBot === true,
      },
    ]);
  }
  const options = connections
    .sources()
    .filter((source) => source !== 'local')
    .map((source) => {
      const serverHash = serverHashOf(source);
      const server = serverHash === null ? null : connections.serverOf(serverHash);
      return {
        source,
        serverHash,
        connected: connections.get(source).status === 'connected',
        // 设置里的本机命名优先，未命名回退地址（与左栏团队分组同链）。
        name: server?.name || server?.url || serverHash || source,
        url: server?.url ?? '',
        canCreatePublic: botCapabilitiesOf(source)?.canCreatePublicBot === true,
      };
    });
  return resolveTeamBotCreateSources(mode, options);
}

/** What the "+" menu should do for a new member-side Bot right now. */
export type TeamBotCreateRoute =
  | { kind: 'direct'; source: SourceId }
  | { kind: 'picker' }
  | { kind: 'empty' }
  | { kind: 'denied' };

/**
 * Pure menu routing rule: one allowed server → create directly; more than one
 * connected server → let the user pick in the main area; none → nothing to act
 * on; a sole server without public permission → deny (the menu entry should
 * normally be hidden already, this covers races).
 */
export function resolveTeamBotCreateRoute(
  sources: readonly TeamBotCreateSource[],
): TeamBotCreateRoute {
  if (sources.length === 0) return { kind: 'empty' };
  if (sources.length > 1) return { kind: 'picker' };
  const only = sources[0]!;
  return only.allowed ? { kind: 'direct', source: only.source } : { kind: 'denied' };
}
