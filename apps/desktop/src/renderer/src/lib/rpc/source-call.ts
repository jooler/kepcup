import type { TeamRpcMethodName } from '@kepcup/shared';
import { core } from './client.svelte';
import { connections, type SourceId } from './connections.svelte';

/**
 * 按来源分派的 RPC / 事件工具（多来源桌面融合视图，62.08）：
 * `'local'` 恒走既有 `core` 单例（行为与改造前完全等价）；团队来源
 * `team:<serverHash>` 走该来源连接（team-server 的 `/rpc` 成员面）。
 *
 * 休眠铁律：`source` 缺省恒为 `'local'`，本地 Bot 的既有调用路径不变。
 * web 团队端点（`window.kepcup.isWeb`）来源仍是 `'local'` 且 core 即
 * team-server——同一调用自动落回服务端，不另分支。
 */

export function isTeamSource(source: SourceId): boolean {
  return source !== 'local';
}

/** 普通 core 面方法：按来源派发（local → core.call；团队 → 该来源连接）。 */
export async function callSource<T = unknown>(
  source: SourceId,
  method: string,
  input?: unknown,
): Promise<T> {
  if (source === 'local') return (await core.call(method, input)) as T;
  return (await connections.get(source).call(method, input)) as T;
}

/** 团队层方法（`team.*`）：与 callSource 同派发，编译期约束方法名。 */
export async function callSourceTeam<M extends TeamRpcMethodName, T = unknown>(
  source: SourceId,
  method: M,
  input?: unknown,
): Promise<T> {
  if (source === 'local') return (await core.callTeam(method, input)) as T;
  return (await connections.get(source).callTeam(method, input)) as T;
}

/** 订阅来源上的 core 事件（local → core.onEvent；团队 → 该连接的事件流）。 */
export function onSourceEvent(
  source: SourceId,
  event: string,
  handler: (payload: unknown) => void,
): () => void {
  if (source === 'local') return core.onEvent(event, handler);
  return connections.get(source).onEvent(event, handler);
}

/** 订阅来源连接建立（含重连）回调。 */
export function onSourceConnected(source: SourceId, handler: () => void): () => void {
  if (source === 'local') return core.onConnected(handler);
  return connections.get(source).onConnected(handler);
}
